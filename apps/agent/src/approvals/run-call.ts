import { approvedCalls, groupableEmail, mcpResultText, runApprovedCarlCall } from "@carl/core";
import type { PendingCall, ResultStore, SuspendedTask } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import { carlCommands } from "../carl-commands.js";
import { runApprovedPageCall } from "../pages/task.js";
import { agentLogger, errorCode } from "../wiring/config.js";
import type { wireThread } from "../wiring/thread.js";
import type { ApprovalRow } from "./store.js";

type ThreadWiring = Awaited<ReturnType<typeof wireThread>>;

const rejectedResult =
  "The member rejected this call, so Carl didn't run it. Don't retry it; tell the member it wasn't done.";
const closedByMember =
  "The member closed the browser instead of handing it back. Don't open it again; answer with what you have.";
const approvedMcpDeadlineMs = 60_000;
const unconfirmedResult =
  "Carl doesn't know whether this call ran. Don't retry it; tell the member to check.";

export interface Decision {
  readonly result: string;
  readonly untrusted: boolean;
  /** A grouped approval's other calls, by tool call ID. */
  readonly copyResults?: Readonly<Record<string, string>>;
  /** Posted by Carl itself, so a partial failure is reported whatever the model writes. */
  readonly notice?: string | undefined;
}

export function rejectedDecision(call: PendingCall): Decision {
  if (call.kind === "browser" && call.tool === "take_over_browser")
    return { result: closedByMember, untrusted: false };
  const copies = call.kind === "mcp" ? (call.copies ?? []) : [];
  return {
    result: rejectedResult,
    untrusted: false,
    copyResults: Object.fromEntries(copies.map(({ toolCallId }) => [toolCallId, rejectedResult])),
  };
}

type BrowserCall = Extract<PendingCall, { kind: "browser" }>;
type McpCall = Extract<PendingCall, { kind: "mcp" }>;
interface McpRun {
  readonly row: ApprovalRow;
  readonly state: SuspendedTask;
  readonly wiring: ThreadWiring;
  readonly results: ResultStore;
}

/** One stored call of an approval, with its stored arguments. */
async function runMcpCall(
  call: McpCall,
  args: McpCall["args"],
  { row, state, wiring, results }: McpRun,
) {
  const logger = agentLogger();
  if (!wiring.mcp) {
    return { ok: false, result: "Carl didn't run it: connections are off.", untrusted: false };
  }
  const actor = state.mcp?.actor ?? {
    memberId: row.requester,
    ...(row.org_id === null ? {} : { orgId: row.org_id }),
  };
  const outcome = await wiring.mcp.call({
    taskId: row.task_id,
    actor,
    connectionId: call.connectionId,
    tool: call.tool,
    args,
    approved: true,
    ...(call.request && { request: call.request }),
    deadline: Date.now() + approvedMcpDeadlineMs,
  });
  logger.info("approval.call.finished", {
    approvalId: row.id,
    taskId: row.task_id,
    tool: call.tool,
    connectionId: call.connectionId,
    code: outcome.ok ? "ok" : outcome.code,
  });
  return outcome.ok
    ? {
        ok: true,
        result: await mcpResultText(row.task_id, outcome.text, { results, logger }),
        untrusted: true,
      }
    : { ok: false, result: `Carl didn't run it: ${outcome.message}`, untrusted: false };
}

function partialFailure(call: McpCall, failed: readonly McpCall["args"][], total: number) {
  if (!failed.length) return;
  const [verb, noun] = call.tool === "create_draft" ? ["created", "drafts"] : ["sent", "emails"];
  const names = failed.map((args) => {
    const email = groupableEmail({ ...call, args });
    const to = [...(email?.to ?? []), ...(email?.cc ?? []), ...(email?.bcc ?? [])];
    return `• ${escapeSlack(to.join(", "))}`;
  });
  return [
    `Carl ${verb} ${String(total - failed.length)} of ${String(total)} ${noun} you approved. Not confirmed:`,
    ...names,
    "Check Gmail before asking again. Carl won't retry them by itself.",
  ].join("\n");
}

/**
 * Runs a grouped approval's calls one after another, each once. A failed call doesn't stop the
 * rest, and the thread is told which ones weren't confirmed.
 */
async function runMcpGroup(call: McpCall, run: McpRun): Promise<Decision> {
  const calls = approvedCalls(call);
  const failed: McpCall["args"][] = [];
  const answers: [string, string][] = [];
  let untrusted = false;
  for (const { toolCallId, args } of calls) {
    let answer;
    try {
      answer = await runMcpCall(call, args, run);
    } catch (error) {
      agentLogger().error("approval.call.threw", {
        approvalId: run.row.id,
        code: errorCode(error),
      });
      answer = { ok: false, result: unconfirmedResult, untrusted: false };
    }
    if (!answer.ok) failed.push(args);
    untrusted ||= answer.untrusted;
    answers.push([toolCallId, answer.result]);
  }
  const copyResults = Object.fromEntries(answers);
  return {
    result: copyResults[call.toolCallId] ?? unconfirmedResult,
    copyResults,
    untrusted,
    notice: partialFailure(call, failed, calls.length),
  };
}

/**
 * Runs exactly the stored calls with the stored arguments, as the requester. The workspace checks
 * access again: a refusal becomes the result the model sees, and nothing else runs. A large
 * result is stored under the task, like any other, so the resumed task can read it.
 */
export async function runApprovedCall(
  row: ApprovalRow,
  state: SuspendedTask,
  wiring: ThreadWiring,
  results: ResultStore,
  browser: (call: BrowserCall) => Promise<Decision>,
): Promise<Decision> {
  const { call } = row;
  const logger = agentLogger();
  const fields = { approvalId: row.id, taskId: row.task_id, tool: call.tool };
  if (call.kind === "mcp") {
    const run = { row, state, wiring, results };
    if (call.copies) return runMcpGroup(call, run);
    const { result, untrusted } = await runMcpCall(call, call.args, run);
    return { result, untrusted };
  }
  if (call.kind === "browser") return browser(call);
  if (call.kind === "page") {
    const task = { ref: row.thread, memberId: row.requester };
    const result = await runApprovedPageCall(call, task, wiring);
    logger.info("approval.call.finished", { ...fields, code: "ok" });
    return { result, untrusted: false };
  }
  if (!row.trigger) {
    return { result: "Carl didn't run it: the request has no conversation.", untrusted: false };
  }
  try {
    // The commands enforce who may do what, at the time the call runs.
    const result = await runApprovedCarlCall(carlCommands(row.trigger, wiring), call);
    logger.info("approval.call.finished", { ...fields, code: "ok" });
    return { result, untrusted: false };
  } catch (error) {
    logger.warn("approval.call.failed", { ...fields, code: errorCode(error) });
    return { result: "Carl couldn't run that command.", untrusted: false };
  }
}
