import type { ModelMessage, SystemModelMessage, ToolSet } from "ai";
import type { ThreadRef } from "../ids.js";
import type { ModelSpec } from "../model.js";
import { providerSchema } from "./tool-estimate.js";

// Five-minute TTL, which is what metering prices cache writes at.
// @ai-sdk/anthropic, its Bedrock wrapper and @openrouter/ai-sdk-provider read
// `anthropic.cacheControl`.
const breakpoint = { anthropic: { cacheControl: { type: "ephemeral" } } };

type ProviderOptions = NonNullable<SystemModelMessage["providerOptions"]>;

export interface PromptCache {
  /** Whether to place Anthropic `cache_control` breakpoints. */
  readonly breakpoints: boolean;
  /** Call-level provider options, such as OpenRouter's sticky-routing session. */
  readonly providerOptions?: ProviderOptions;
}

const encoder = new TextEncoder();

/** A per-thread OpenRouter session ID that does not reveal the Slack IDs. */
export async function threadSessionId(ref: ThreadRef): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${ref.workspaceId}/${ref.channelId}/${ref.threadTs}`),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"));
  return `carl-${hex.join("").slice(0, 32)}`;
}

export function promptCache(spec: ModelSpec, sessionId: string): PromptCache {
  const anthropicModel =
    spec.provider === "anthropic" ||
    // Every Bedrock model Carl prices is Claude through the Anthropic Messages API.
    spec.provider === "bedrock" ||
    (spec.provider === "openrouter" && spec.id.startsWith("anthropic/"));
  return {
    breakpoints: anthropicModel,
    ...(spec.provider === "openrouter"
      ? { providerOptions: { openrouter: { session_id: sessionId } } }
      : {}),
  };
}

function withBreakpoint(options: ProviderOptions | undefined): ProviderOptions {
  return { ...options, anthropic: { ...options?.anthropic, ...breakpoint.anthropic } };
}

/** Tools sorted by name, so the request prefix does not depend on insertion order. */
export function sortedTools(tools: ToolSet): ToolSet {
  return Object.fromEntries(Object.entries(tools).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The step's request with breakpoints on the last tool, the system block and the last message.
 * Returns copies; the caller's tools and messages are not changed.
 */
export function cachedRequest(
  cache: PromptCache,
  instructions: string,
  tools: ToolSet,
  messages: readonly ModelMessage[],
) {
  const sorted = Object.fromEntries(
    Object.entries(sortedTools(tools)).map(([name, tool]): [string, ToolSet[string]] => [
      name,
      { ...tool, inputSchema: providerSchema(tool.inputSchema) },
    ]),
  );
  if (!cache.breakpoints) {
    return { instructions, tools: sorted, messages: [...messages] };
  }
  const entries = Object.entries(sorted);
  const lastTool = entries.at(-1);
  if (lastTool) {
    const [name, tool] = lastTool;
    entries[entries.length - 1] = [
      name,
      { ...tool, providerOptions: withBreakpoint(tool.providerOptions) },
    ];
  }
  const lastMessage = messages.at(-1);
  return {
    instructions: {
      role: "system",
      content: instructions,
      providerOptions: breakpoint,
    } satisfies SystemModelMessage,
    tools: Object.fromEntries(entries),
    messages: lastMessage
      ? [
          ...messages.slice(0, -1),
          { ...lastMessage, providerOptions: withBreakpoint(lastMessage.providerOptions) },
        ]
      : [],
  };
}
