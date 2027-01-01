import { inboundFileLimits } from "../chat.js";
import { modelMessageSchema } from "ai";
import type { JSONValue, ModelMessage } from "ai";
import { z } from "zod";
import { browserCallName, browserLimits } from "../browser.js";
import { carlToolName } from "../commands.js";
import type { CarlToolName } from "../commands.js";
import { approvedCalls, isEmailCopy, isRepeatedCall, maxEmailCopies } from "./email-group.js";
import { connectionId, mcpActor, mcpCatalogEntry } from "../mcp/contracts.js";
import type { McpActor, McpCatalogEntry } from "../mcp/contracts.js";
import { mcpPreset } from "../mcp/presets.js";
import { modelSpec } from "../model.js";
import type { ModelSpec } from "../model.js";
import type { PolicyTaskState } from "../tool-policy.js";

const toolArguments = z.record(z.string(), z.json());
const toolCallId = z.string().min(1).max(256);

/**
 * The call a paused task waits on, with the exact arguments a member approves. A matching email to
 * several people also lists the other calls (ADR 0049), which the same decision covers.
 */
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
    /** A REST API's tool: the method and address this call sends. */
    request: z.string().optional(),
    copies: z
      .array(z.object({ toolCallId, args: toolArguments }))
      .max(maxEmailCopies - 1)
      .optional(),
  }),
  // The page's fingerprint stays with the open browser: a restart means asking again.
  z.object({
    kind: z.literal("browser"),
    toolCallId,
    tool: browserCallName,
    site: z.string().min(1).max(253),
    args: toolArguments,
  }),
]);
export type PendingCall = z.output<typeof pendingCall>;

/** How long a member has to decide: a browser is paid by the minute, so its requests are short. */
export function approvalWait(call: PendingCall) {
  const minute = 60_000;
  return call.kind === "browser"
    ? {
        ms: browserLimits.waitMinutes * minute,
        text: `${String(browserLimits.waitMinutes)} minutes`,
      }
    : { ms: 24 * 60 * minute, text: "24 hours" };
}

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
  /** The member's personal skills this task may load, by name (ADR 0047). */
  readonly personalSkills?: readonly string[] | undefined;
  /** The task has used a browser, so it keeps the longer limits. */
  readonly browser?: true | undefined;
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
  personalSkills: z.array(z.string()).optional(),
  browser: z.literal(true).optional(),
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
  /** The results of a grouped approval's other calls, by tool call ID. */
  readonly copyResults?: Readonly<Record<string, string>> | undefined;
}

const waiting = "Waiting for a member to approve this call.";
const oneAtATime =
  "Carl can wait for only one approval at a time. Ask for this after the first is decided.";
const unavailable = "This action needs approval, which isn't available here.";
const tooLarge = "The arguments are too large to show for approval.";
const tooMany = `One approval covers at most ${String(maxEmailCopies)} emails. Send the rest after this is decided.`;
const groupTooLarge =
  "These emails are too large to show in one approval. Send the rest after this is decided.";
const repeated = "This exact email is already waiting for approval, so Carl didn't add it again.";

/**
 * Holds the first Ask call of one task run, plus later copies of the same email. Tool executors
 * decide a call's policy, then call `hold` for an Ask call and return its text to the model as the
 * tool result.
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
    if (this.held) return this.join(this.held, call);
    if (!approvalArgumentChunks(call.args)) return tooLarge;
    this.held = call;
    return waiting;
  }

  private join(held: PendingCall, next: PendingCall) {
    if (held.kind !== "mcp" || next.kind !== "mcp" || !isEmailCopy(held, next)) return oneAtATime;
    if (isRepeatedCall(held, next)) return repeated;
    const calls = approvedCalls(held);
    if (calls.length >= maxEmailCopies) return tooMany;
    const emails = [...calls.map(({ args }) => args), next.args];
    if (!approvalArgumentChunks({ emails })) return groupTooLarge;
    const { toolCallId: id, args } = next;
    this.held = { ...held, copies: [...(held.copies ?? []), { toolCallId: id, args }] };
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

/** The paused task's messages with each decided call's placeholder result replaced. */
export function resumedMessages(
  { messages, toolCallId: id }: SuspendedTask,
  result: string,
  copyResults: Readonly<Record<string, string>> = {},
) {
  const results = new Map([...Object.entries(copyResults), [id, result]]);
  return messages.map((message): ModelMessage => {
    if (message.role !== "tool") return message;
    const content = message.content.map((part): typeof part => {
      if (part.type !== "tool-result") return part;
      const value = results.get(part.toolCallId);
      return value === undefined ? part : { ...part, output: { type: "text", value } };
    });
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
  change_skill: "skill",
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
  if (call.kind === "mcp") {
    const { tool, connectionName: connection, request } = call;
    // The tool's name comes from the API's document, so show what the call really does.
    const shown = request && request.length > 500 ? `${request.slice(0, 500)}…` : request;
    return { tool, connection, ...(shown && { description: `Sends ${shown}` }) };
  }
  if (call.kind === "browser") return { tool: call.tool, connection: call.site };
  const action = plain(call.args.action);
  const subject = subjects[call.tool];
  if (!action || !subject) return { tool: call.tool };
  const verb = action.charAt(0).toUpperCase() + action.slice(1);
  return {
    tool: action,
    description: `${verb} ${subject} ${plain(call.args.id ?? call.args.name) ?? ""}.`.replace(
      " .",
      ".",
    ),
  };
}
