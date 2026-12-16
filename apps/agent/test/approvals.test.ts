import { inboundMessage, memberId, workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { FakeLanguageModel, signSlackRequest } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { simulateReadableStream } from "ai";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/index.js";
import { approvalJob, threadAgentName } from "../src/job.js";
import type { ApprovalJob } from "../src/job.js";
import { McpCrypto } from "../src/mcp/crypto.js";
import { wireThread } from "../src/wiring/thread.js";

const root = "https://carl.example.test";
const endpoint = "https://reports.example.test/mcp";
const requester = memberId.parse("U_MEMBER");
const admin = memberId.parse("U_ADMIN");
const other = memberId.parse("U_OTHER");
const channel = "C_APPROVE";
const threadTs = "300.001";
const permalink = (channel: string, ts: string) =>
  `https://example.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
const network = setupNetwork();
const slack: { method: string; fields: Record<string, string> }[] = [];
const toolCalls: { name: string | undefined; arguments: unknown }[] = [];
/** A JSON array well over 4 KiB, so the result is stored as a handle. */
const largeReport = JSON.stringify(
  Array.from({ length: 200 }, (_, row) => ({ id: `R-${String(row)}`, note: "quarterly figures" })),
);
let nextTs = 0;

const rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({
      protocolVersion: z.string().optional(),
      name: z.string().optional(),
      arguments: z.record(z.string(), z.json()).optional(),
    })
    .optional(),
});

beforeAll(() => {
  network.enable();
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});
beforeEach(() => {
  slack.length = 0;
  toolCalls.length = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const fields: Record<string, string> = {};
      for (const [key, value] of await request.formData()) {
        if (typeof value === "string") fields[key] = value;
      }
      slack.push({ method: params.method, fields });
      switch (params.method) {
        case "users.info":
          return HttpResponse.json({
            ok: true,
            user: { id: fields.user, is_admin: fields.user === admin },
          });
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: "D_APPROVER" } });
        case "chat.getPermalink":
          return HttpResponse.json({
            ok: true,
            permalink: permalink(fields.channel ?? "", fields.message_ts ?? ""),
          });
        case "conversations.replies":
          return HttpResponse.json({
            ok: true,
            messages: [{ ts: "300.002", text: "list the reports", user: requester }],
          });
        default:
          return HttpResponse.json({ ok: true, ts: `400.${String(++nextTs).padStart(6, "0")}` });
      }
    }),
    http.get(endpoint, () => new HttpResponse(null, { status: 405 })),
    http.post(endpoint, async ({ request }) => {
      const { id, method, params } = rpc.parse(await request.json());
      const reply = (result: object) => HttpResponse.json({ jsonrpc: "2.0", id, result });
      const schema = { type: "object", properties: { query: { type: "string" } } };
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1.0" },
          });
        case "notifications/initialized":
          return new HttpResponse(null, { status: 202 });
        case "tools/list":
          return reply({
            tools: [
              {
                name: "list_reports",
                description: "Read reports",
                inputSchema: schema,
                annotations: { readOnlyHint: true },
              },
              { name: "get_report", description: "Get one report", inputSchema: schema },
            ],
          });
        case "tools/call": {
          toolCalls.push({ name: params?.name, arguments: params?.arguments });
          const text =
            params?.name === "get_report" ? largeReport : "Report https://example.org/q4";
          return reply({ content: [{ type: "text", text }] });
        }
        default:
          return HttpResponse.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "?" } });
      }
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

type LanguageModelV4StreamPart =
  Awaited<ReturnType<FakeLanguageModel["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

const usage = {
  inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};

function toolStep(toolName: string, input: object, id = "ask-1"): LanguageModelV4StreamPart[] {
  return [
    { type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) },
    { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: "" }, usage },
  ];
}

const callTool = (name: string, args: object, id?: string) =>
  toolStep("call_tool", { name, arguments: args }, id);

function textStep(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: "text-start" as const, id: "t" },
    { type: "text-delta" as const, id: "t", delta: text },
    { type: "text-end" as const, id: "t" },
    { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "" }, usage },
  ];
}

/** A model that plays the given steps in order, one per model call. */
function scriptedModel(steps: LanguageModelV4StreamPart[][]) {
  // Streams are built inside each call: workerd refuses I/O objects made in another context.
  return new FakeLanguageModel({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream({
          chunks: [{ type: "stream-start" as const, warnings: [] }, ...(steps.shift() ?? [])],
        }),
      }),
  });
}

async function connectMetrics(team: WorkspaceId) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  const start = await stub.mcpCommand({
    actor: { memberId: admin },
    channelId: channel,
    threadTs,
    action: { kind: "connect", target: endpoint, private: false, name: "metrics" },
  });
  const url = z.url().parse(/<(https?:[^|>]+)\|/.exec(start.text)?.[1]);
  const token = new URL(url).pathname.split("/").at(-1) ?? "";
  const claims = await new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY).verify(token);
  if (!claims) throw new Error("Expected a connect link");
  const connected = await worker.fetch(new Request(url), env, createExecutionContext());
  expect(connected.status).toBe(200);
  const connectionId = claims.connectionId;
  // An admin allows get_report; list_reports keeps asking despite its read-only hint.
  await stub.mcpCommand({
    actor: { memberId: admin },
    channelId: channel,
    threadTs,
    action: { kind: "allow", id: connectionId, tool: "get_report" },
  });
  return { stub, connectionId };
}

/** Runs one message through the thread with a scripted model, as the given member. */
async function ask(team: WorkspaceId, member: string, text: string, model: FakeLanguageModel) {
  const message = inboundMessage.parse({
    workspaceId: team,
    channelId: channel,
    threadTs,
    messageTs: "300.002",
    userId: member,
    eventId: `Ev_${team}`,
    text,
    trigger: "mention",
  });
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(message));
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "wireTask", {
      value: ((bindings, workspace, _overrides, audience) =>
        wireThread(
          bindings,
          workspace,
          {
            // A priced model whose tool schemas fit the self-host test spend cap.
            models: {
              resolve: (_workspace, spec) =>
                Promise.resolve({ model, spec: { ...spec, id: "claude-haiku-5-5" } }),
            },
          },
          audience,
        )) satisfies typeof wireThread,
    });
  });
  await thread.run({ kind: "message", eventId: message.eventId, retryNum: 0, message });
  return thread;
}

const approvalRow = z.object({
  id: z.string(),
  status: z.string(),
  state: z.string().nullable(),
  card_channel: z.string(),
  card_ts: z.string(),
});

async function approvals(thread: Awaited<ReturnType<typeof ask>>) {
  return runInDurableObject(thread, (_agent, state) =>
    approvalRow.array().parse(state.storage.sql.exec("SELECT * FROM approvals").toArray()),
  );
}

async function onlyApproval(thread: Awaited<ReturnType<typeof ask>>) {
  const [row, ...rest] = await approvals(thread);
  expect(rest).toEqual([]);
  if (!row) throw new Error("Expected an approval request");
  return row;
}

async function storedResults(thread: Awaited<ReturnType<typeof ask>>) {
  return runInDurableObject(
    thread,
    (_agent, state) => state.storage.sql.exec("SELECT handle FROM task_results").toArray().length,
  );
}

function click(
  team: WorkspaceId,
  row: z.output<typeof approvalRow>,
  decision: "approve" | "reject",
  member: string,
): ApprovalJob {
  return approvalJob.parse({
    kind: "approval",
    workspaceId: team,
    thread: threadAgentName({ workspaceId: team, channelId: channel, threadTs }),
    approvalId: row.id,
    decision,
    memberId: member,
    cardChannel: row.card_channel,
    cardTs: row.card_ts,
  });
}

async function ledger(team: WorkspaceId) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  return runInDurableObject(stub, (_agent, state) =>
    state.storage.sql
      .exec<{
        kind: string;
        reservation_id: string;
      }>("SELECT kind, reservation_id FROM ledger_entries ORDER BY rowid")
      .toArray(),
  );
}

function sent(method: string) {
  return slack.filter((entry) => entry.method === method);
}

function cardPosts() {
  return sent("chat.postMessage").filter(({ fields }) => fields.blocks !== undefined);
}

async function expectActivity(team: WorkspaceId, row: object) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  await vi.waitFor(async () => {
    const activity = await stub.dashboardActivity({ workspaceId: team, memberId: requester });
    expect(activity).toMatchObject([row]);
  });
}

/** Reads a large report (stored as a handle), then asks to run list_reports. */
async function askForReports(team: WorkspaceId, finalText = "The Q4 report is ready.") {
  const { stub, connectionId } = await connectMetrics(team);
  const model = scriptedModel([
    callTool(`${connectionId}/get_report`, { query: "q3" }, "read-1"),
    callTool(`${connectionId}/list_reports`, { query: "q4" }),
    textStep(finalText),
  ]);
  const thread = await ask(team, requester, "<@U_CARL> use metrics to list reports", model);
  return { stub, connectionId, model, thread, row: await onlyApproval(thread) };
}

it("asks before a custom read-only-hinted tool, then runs it once after the requester approves", async () => {
  const team = workspaceId.parse("T_APPROVE_FLOW");
  const { model, thread, row } = await askForReports(team);

  // The card shows both buttons and the exact arguments; the Ask tool hasn't run.
  const [card] = cardPosts();
  expect(card?.fields).toMatchObject({ channel, thread_ts: threadTs });
  const blocks = card?.fields.blocks ?? "";
  expect(blocks).toContain("approval:approve");
  expect(blocks).toContain("approval:reject");
  expect(blocks).toContain('\\"query\\": \\"q4\\"');
  expect(blocks).toContain("*List reports* in *metrics*");
  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
  expect(model.doStreamCalls).toHaveLength(2);
  expect(row).toMatchObject({ status: "pending", card_channel: channel });
  expect(row.state).not.toBeNull();
  // Each asking step is settled: no reservation is held while the task waits.
  const waiting = await ledger(team);
  expect(waiting.map(({ kind }) => kind)).toEqual(["reserve", "settle", "reserve", "settle"]);
  // The large result stored before the wait survives it.
  expect(await storedResults(thread)).toBe(1);
  await expectActivity(team, {
    status: "waiting",
    tool: "list_reports",
    connection: "metrics",
    link: permalink(row.card_channel, row.card_ts),
  });

  await thread.decideApproval(click(team, row, "approve", requester));

  expect(toolCalls).toEqual([
    { name: "get_report", arguments: { query: "q3" } },
    { name: "list_reports", arguments: { query: "q4" } },
  ]);
  expect(sent("chat.update").at(-1)?.fields.text).toContain("Approved by <@U_MEMBER>");
  expect(sent("chat.update").at(-1)?.fields.blocks).not.toContain("approval:approve");
  expect(model.doStreamCalls).toHaveLength(3);
  expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain("Report https://example.org/q4");
  // The resumed step reserves again through the member's spend limits.
  const rows = await ledger(team);
  expect(rows.map(({ kind }) => kind)).toEqual([
    "reserve",
    "settle",
    "reserve",
    "settle",
    "reserve",
    "settle",
  ]);
  expect(new Set(rows.map(({ reservation_id }) => reservation_id)).size).toBe(3);
  expect(sent("chat.stopStream").at(-1)?.fields.markdown_text).toBe("The Q4 report is ready.");
  expect(await onlyApproval(thread)).toMatchObject({ status: "approved", state: null });
  expect(await storedResults(thread)).toBe(0);
  await expectActivity(team, {
    status: "done",
    tool: null,
    connection: null,
    link: permalink(channel, threadTs),
  });
}, 20_000);

it("runs nothing on reject, gives the model the rejection and deletes stored results", async () => {
  const team = workspaceId.parse("T_APPROVE_REJECT");
  const { model, thread, row } = await askForReports(team, "Okay, I didn't run it.");

  await thread.decideApproval(click(team, row, "reject", requester));

  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
  expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain(
    "The member rejected this call, so Carl didn't run it.",
  );
  expect(sent("chat.update").at(-1)?.fields.text).toContain("Rejected by <@U_MEMBER>");
  expect(await onlyApproval(thread)).toMatchObject({ status: "rejected", state: null });
  expect(await storedResults(thread)).toBe(0);
  await expectActivity(team, { status: "done", link: permalink(channel, threadTs) });
}, 20_000);

it("runs the call once for a double click and a duplicate queue delivery", async () => {
  const team = workspaceId.parse("T_APPROVE_TWICE");
  const { model, thread, row } = await askForReports(team);
  const job = click(team, row, "approve", requester);

  await Promise.all([thread.decideApproval(job), thread.decideApproval(job)]);
  const batch = createMessageBatch("carl-jobs", [
    { id: "approval-retry", timestamp: new Date(), attempts: 1, body: job },
  ]);
  const context = createExecutionContext();
  await worker.queue(batch, env, context);
  expect((await getQueueResult(batch, context)).explicitAcks).toEqual(["approval-retry"]);

  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report", "list_reports"]);
  expect(model.doStreamCalls).toHaveLength(3);
  expect(sent("chat.update")).toHaveLength(1);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  await vi.waitFor(async () => {
    await expect(
      workspace.dashboardAudit({ workspaceId: team, memberId: admin, filter: "approvals" }),
    ).resolves.toMatchObject([
      {
        id: row.id,
        actor: requester,
        link: permalink(channel, threadTs),
        detail: { kind: "approval", decision: "approve", tool: "list_reports" },
      },
    ]);
  });
}, 20_000);

it("refuses a click from someone else, then accepts an admin's", async () => {
  const team = workspaceId.parse("T_APPROVE_ADMIN");
  const { thread, row } = await askForReports(team);

  await thread.decideApproval(click(team, row, "approve", other));
  expect(sent("chat.postEphemeral").at(-1)?.fields).toMatchObject({
    channel,
    user: other,
    text: "Only <@U_MEMBER> or a workspace admin can approve or reject this.",
  });
  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
  expect((await onlyApproval(thread)).status).toBe("pending");

  await thread.decideApproval(click(team, row, "approve", admin));
  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report", "list_reports"]);
  expect(sent("chat.update").at(-1)?.fields.text).toContain("Approved by <@U_ADMIN>");
}, 20_000);

it("treats a click after the deadline as expiry and runs nothing", async () => {
  const team = workspaceId.parse("T_APPROVE_LATE");
  const { model, thread, row } = await askForReports(team);
  await runInDurableObject(thread, (_agent, state) => {
    state.storage.sql.exec("UPDATE approvals SET expires_at = 0 WHERE id = ?", row.id);
  });

  await thread.decideApproval(click(team, row, "approve", requester));

  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
  expect(model.doStreamCalls).toHaveLength(2);
  expect(sent("chat.update").at(-1)?.fields.text).toContain("Expired: not run");
  expect(sent("chat.postMessage").at(-1)?.fields).toMatchObject({
    channel,
    thread_ts: threadTs,
    text: "The request to run `list_reports` expired after 24 hours, so Carl didn't run it.",
  });
  expect(await onlyApproval(thread)).toMatchObject({ status: "expired", state: null });
  expect(await storedResults(thread)).toBe(0);
}, 20_000);

it("expires an unanswered request from its timer and deletes the waiting state", async () => {
  const team = workspaceId.parse("T_APPROVE_TIMER");
  const { thread, row } = await askForReports(team);
  const timers = await runInDurableObject(thread, async (agent) =>
    (await agent.listSchedules()).filter(({ callback }) => callback === "expireApproval"),
  );
  expect(timers).toHaveLength(1);
  expect(await storedResults(thread)).toBe(1);

  await runInDurableObject(thread, (agent) => agent.expireApproval({ id: row.id }));
  await runInDurableObject(thread, (agent) => agent.expireApproval({ id: row.id }));

  expect(sent("chat.update")).toHaveLength(1);
  expect(sent("chat.postMessage").at(-1)?.fields.text).toContain("expired after 24 hours");
  expect(await onlyApproval(thread)).toMatchObject({ status: "expired", state: null });
  expect(await storedResults(thread)).toBe(0);
  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
  await expectActivity(team, { status: "expired" });
}, 20_000);

it("tells the thread when an approved call throws after the card flips to Approved", async () => {
  const team = workspaceId.parse("T_APPROVE_THROWS");
  const { model, thread, row } = await askForReports(team);
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "wireTask", {
      value: (async (bindings, workspace, _overrides, audience) => {
        const wiring = await wireThread(
          bindings,
          workspace,
          { models: { resolve: (_team, spec) => Promise.resolve({ model, spec }) } },
          audience,
        );
        const { mcp } = wiring;
        if (!mcp) throw new Error("Expected MCP");
        return {
          ...wiring,
          mcp: { ...mcp, call: () => Promise.reject(new Error("Connection reset")) },
        };
      }) satisfies typeof wireThread,
    });
  });
  slack.length = 0;

  await thread.decideApproval(click(team, row, "approve", requester));

  expect(sent("chat.update").at(-1)?.fields.text).toContain("Approved by <@U_MEMBER>");
  const note = sent("chat.postMessage").at(-1);
  expect(note?.fields).toMatchObject({ channel, thread_ts: threadTs });
  expect(note?.fields.text).toContain("couldn't finish what was approved");
  expect(await onlyApproval(thread)).toMatchObject({ status: "approved", state: null });
  await expectActivity(team, { status: "failed", link: permalink(channel, threadTs) });
}, 20_000);

it("refuses an approved call when the connection was disabled in the meantime", async () => {
  const team = workspaceId.parse("T_APPROVE_REVOKED");
  const { stub, connectionId, model, thread, row } = await askForReports(team, "It's disabled.");
  await stub.mcpCommand({
    actor: { memberId: admin },
    channelId: channel,
    threadTs,
    action: { kind: "disable", id: connectionId },
  });

  await thread.decideApproval(click(team, row, "approve", requester));

  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
  expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain(
    "Carl didn't run it: This connection is disabled.",
  );
  expect(await onlyApproval(thread)).toMatchObject({ status: "approved", state: null });
}, 20_000);

it("asks before Carl disconnects a connection and disconnects it after approval", async () => {
  const team = workspaceId.parse("T_APPROVE_DISCONNECT");
  const { stub, connectionId } = await connectMetrics(team);
  const model = scriptedModel([
    toolStep("manage_connection", { id: connectionId, action: "disconnect" }),
    textStep("Disconnected."),
  ]);
  const listed = async () =>
    (
      await stub.mcpCommand({
        actor: { memberId: admin },
        channelId: channel,
        threadTs,
        action: { kind: "connections" },
      })
    ).text;
  const thread = await ask(team, admin, "<@U_CARL> please disconnect the reports tool", model);
  const row = await onlyApproval(thread);
  expect(cardPosts()[0]?.fields.blocks).toContain("Disconnect connection");
  expect(await listed()).toContain(connectionId);

  await thread.decideApproval(click(team, row, "approve", admin));

  expect(await listed()).not.toContain(connectionId);
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
    "Carl sent the result by direct message",
  );
}, 20_000);

async function signedInteraction(payload: unknown, secret = "fixture-signing-secret") {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const headers = await signSlackRequest(body, secret, Math.floor(Date.now() / 1_000));
  headers.set("content-type", "application/x-www-form-urlencoded");
  return new Request(`${root}/slack/interactivity`, { method: "POST", body, headers });
}

it("queues a signed approval click from the interactivity route and acknowledges at once", async () => {
  const send = vi.fn<Queue["send"]>().mockResolvedValue({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  });
  const bindings = { ...env, CARL_JOBS: { send, sendBatch: vi.fn<Queue["sendBatch"]>() } };
  const post = (request: Request) => worker.fetch(request, bindings, createExecutionContext());
  const thread = threadAgentName({
    workspaceId: workspaceId.parse("T1"),
    channelId: "C1",
    threadTs,
  });
  const value = JSON.stringify({ thread, id: "b".repeat(32) });
  const payload = {
    type: "block_actions",
    team: { id: "T1" },
    user: { id: "U_CLICKER" },
    trigger_id: "trigger",
    container: { type: "message", message_ts: "2.2", channel_id: "C1" },
    actions: [{ action_id: "approval:approve", value, action_ts: "3.3" }],
  };

  expect((await post(await signedInteraction(payload, "wrong-fixture"))).status).toBe(401);
  expect((await post(await signedInteraction({ type: "block_actions" }))).status).toBe(400);
  // A click can't reach another workspace's thread.
  expect((await post(await signedInteraction({ ...payload, team: { id: "T2" } }))).status).toBe(
    400,
  );
  const noValue = { ...payload, actions: [{ action_id: "approval:reject", action_ts: "1" }] };
  expect((await post(await signedInteraction(noValue))).status).toBe(400);
  expect(send).not.toHaveBeenCalled();

  const accepted = await post(await signedInteraction(payload));
  expect(accepted.status).toBe(200);
  expect(await accepted.text()).toBe("");
  expect(send).toHaveBeenCalledExactlyOnceWith({
    kind: "approval",
    workspaceId: "T1",
    thread,
    approvalId: "b".repeat(32),
    decision: "approve",
    memberId: "U_CLICKER",
    cardChannel: "C1",
    cardTs: "2.2",
  });
});
