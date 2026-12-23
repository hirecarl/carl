import { inboundFileLimits } from "../chat.js";
import { modelMessageSchema } from "ai";
import type { JSONValue, ModelMessage } from "ai";
import { z } from "zod";
import { carlToolName } from "../commands.js";
import type { CarlToolName } from "../commands.js";
import { connectionId, mcpActor, mcpCatalogEntry } from "../mcp/contracts.js";
import type { McpActor, McpCatalogEntry } from "../mcp/contracts.js";
import { mcpPreset } from "../mcp/presets.js";
import { modelSpec } from "../model.js";
import type { ModelSpec } from "../model.js";
import type { PolicyTaskState } from "../tool-policy.js";

const toolArguments = z.record(z.string(), z.json());
const toolCallId = z.string().min(1).max(256);

/** The one call a paused task waits on, with the exact arguments a member approves. */
export const pendingCall = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("carl"), toolCallId, tool: carlToolName, args: toolArguments }),
  z.object({
    kind: z.literal("mcp"),
    toolCallId,
    connectionId,
    preset: mcpPreset.optional().catch(undefined),
    connectionName: z.string().min(1),
    tool: z.string().min(1).max(128),
    args: toolArguments,
  }),
]);
export type PendingCall = z.output<typeof pendingCall>;

/** A paused task's working state (ADR 0009: deleted when the approval is decided or expires). */
export interface SuspendedTask {
  readonly kind: "chat" | "mcp";
  readonly messages: ModelMessage[];
  /** The tool call whose placeholder result the decision replaces. */
  readonly toolCallId: string;
  readonly stepsUsed: number;
  readonly calls: number;
  readonly fileReads?: number | undefined;
  readonly readUntrusted: boolean;
  readonly outsideTrigger?: true | undefined;
  readonly grantUntrusted?: boolean | undefined;
  readonly modelOverride?: ModelSpec | undefined;
  readonly scheduleModel?: ModelSpec | undefined;
  /** What an MCP task needs to continue its search_tools / call_tool / read_result loop. */
  readonly mcp?:
    | {
        readonly actor: McpActor;
        readonly catalog: readonly McpCatalogEntry[];
        readonly hint: readonly string[];
        readonly connectionIds?: readonly string[] | undefined;
        readonly privateReply: boolean;
      }
    | undefined;
}

export const suspendedTask: z.ZodType<SuspendedTask> = z.object({
  kind: z.enum(["chat", "mcp"]),
  messages: z.array(modelMessageSchema),
  toolCallId,
  stepsUsed: z.int().nonnegative(),
  calls: z.int().nonnegative(),
  fileReads: z.int().min(0).max(inboundFileLimits.reads).optional(),
  readUntrusted: z.boolean(),
  outsideTrigger: z.literal(true).optional(),
  grantUntrusted: z.boolean().optional(),
  modelOverride: modelSpec.optional(),
  scheduleModel: modelSpec.optional(),
  mcp: z
    .object({
      actor: mcpActor,
      catalog: z.array(mcpCatalogEntry),
      hint: z.array(z.string()),
      connectionIds: z.array(connectionId).optional(),
      privateReply: z.boolean(),
    })
    .optional(),
});

/** Stores a paused task and asks a member to decide its pending call. */
export interface ApprovalRequester {
  request(input: { readonly call: PendingCall; readonly state: SuspendedTask }): Promise<void>;
}

/** Continues a paused task with the decided call's result. */
export interface TaskResume {
  readonly state: SuspendedTask;
  readonly result: string;
}

const waiting = "Waiting for a member to approve this call.";
const oneAtATime =
  "Carl can wait for only one approval at a time. Ask for this after the first is decided.";
const unavailable = "This action needs approval, which isn't available here.";
const tooLarge = "The arguments are too large to show for approval.";

/**
 * Holds the first Ask call of one task run. Tool executors decide a call's policy, then call
 * `hold` for an Ask call and return its text to the model as the tool result.
 */
export class ToolGate implements PolicyTaskState {
  private held: PendingCall | undefined;

  constructor(
    private readonly canWait: boolean,
    private untrusted = false,
  ) {}

  get readUntrusted() {
    return this.untrusted;
  }

  get pending() {
    return this.held;
  }

  /** The task has read a connection tool result or Slack messages from outside the thread. */
  markUntrusted() {
    this.untrusted = true;
  }

  hold(call: PendingCall): string {
    if (!this.canWait) return unavailable;
    if (this.held) return oneAtATime;
    if (!approvalArgumentChunks(call.args)) return tooLarge;
    this.held = call;
    return waiting;
  }
}

/** Stores the task and posts the approval request if a call is pending. True when it waits. */
export async function requestApproval(
  approvals: ApprovalRequester | undefined,
  gate: ToolGate,
  state: Omit<SuspendedTask, "toolCallId" | "readUntrusted">,
): Promise<boolean> {
  const call = gate.pending;
  if (!call || !approvals) return false;
  const { toolCallId: id } = call;
  await approvals.request({
    call,
    state: {
      ...state,
      messages: state.messages.map((message): ModelMessage => {
        if (message.role === "user" && Array.isArray(message.content)) {
          return {
            ...message,
            content: message.content.map((part) =>
              part.type === "image" || (part.type === "file" && part.mediaType.startsWith("image/"))
                ? { type: "text", text: "Slack image omitted during approval." }
                : part,
            ),
          };
        }
        if (message.role !== "tool") return message;
        return {
          ...message,
          content: message.content.map((part) =>
            part.type === "tool-result" &&
            (part.toolName === "read_file" ||
              (state.fileReads !== undefined && part.toolName === "run_python"))
              ? {
                  ...part,
                  output: {
                    type: "text" as const,
                    value: "Slack file contents omitted during approval.",
                  },
                }
              : part,
          ),
        };
      }),
      toolCallId: id,
      readUntrusted: gate.readUntrusted,
    },
  });
  return true;
}

/** The paused task's messages with the decided call's placeholder result replaced. */
export function resumedMessages({ messages, toolCallId: id }: SuspendedTask, result: string) {
  return messages.map((message): ModelMessage => {
    if (message.role !== "tool") return message;
    const content = message.content.map((part): typeof part =>
      part.type === "tool-result" && part.toolCallId === id
        ? { ...part, output: { type: "text", value: result } }
        : part,
    );
    return { ...message, content };
  });
}

// Slack section text is limited to 3,000 characters; leave room for the code fence.
const blockText = 2_900 - 8;
const maxBlocks = 10;

function escapeSlack(char: string) {
  if (char === "&") return "&amp;";
  if (char === "<") return "&lt;";
  if (char === ">") return "&gt;";
  return char;
}

/**
 * The arguments as pretty JSON, split into blocks, with Slack escaping for mrkdwn by default. Undefined when
 * they need more than ten blocks, which is too large to show a member for approval.
 */
export function approvalArgumentChunks(
  args: Readonly<Record<string, JSONValue>>,
  plainText = false,
) {
  const chunks: string[] = [];
  let current = "";
  for (const char of JSON.stringify(args, null, 2)) {
    const escaped = plainText ? char : escapeSlack(char);
    if (current.length + escaped.length > blockText) {
      if (chunks.length + 1 >= maxBlocks) return undefined;
      chunks.push(current);
      current = "";
    }
    current += escaped;
  }
  chunks.push(current);
  return chunks;
}

const subjects: Partial<Record<CarlToolName, string>> = {
  manage_connection: "connection",
  manage_schedule: "schedule",
  schedule_webhook: "the webhook of schedule",
  change_memory: "saved fact",
};

function plain(value: JSONValue | undefined) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
}

/** What the approval message names: the tool, its connection, or a plain description. */
export function describePendingCall(call: PendingCall): {
  readonly tool: string;
  readonly connection?: string;
  readonly description?: string;
} {
  if (call.kind === "mcp") return { tool: call.tool, connection: call.connectionName };
  const action = plain(call.args.action);
  const subject = subjects[call.tool];
  if (!action || !subject) return { tool: call.tool };
  const verb = action.charAt(0).toUpperCase() + action.slice(1);
  return {
    tool: action,
    description: `${verb} ${subject} ${plain(call.args.id) ?? ""}.`.replace(" .", "."),
  };
}
