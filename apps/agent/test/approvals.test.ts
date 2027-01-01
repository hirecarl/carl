import { inboundMessage, memberId, taskId, workspaceId } from "@carl/core";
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
import { McpStore } from "../src/mcp/store.js";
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
let earlierCarlReply = false;
let earlierChannelMessage = false;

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
  earlierCarlReply = false;
  earlierChannelMessage = false;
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
        case "auth.test":
          return HttpResponse.json({ ok: true, user_id: "U_CARL" });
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
        case "conversations.history":
          return HttpResponse.json({
            ok: true,
            messages: earlierChannelMessage
              ? [{ ts: "300.001", text: "Could someone file a login issue?", user: "U_OTHER" }]
              : [],
          });
        case "conversations.replies":
          return HttpResponse.json({
            ok: true,
            messages: [
              ...(earlierCarlReply
                ? [{ ts: "300.001", text: "Earlier reply", user: "U_CARL" }]
                : []),
              { ts: "300.002", text: "list the reports", user: requester },
            ],
          });
        default:
          return HttpResponse.json({ ok: true, ts: `400.${String(++nextTs).padStart(6, "0")}` });
      }
    }),
    http.get(endpoint, () => new HttpResponse(null, { status: 405 })),
    http.post(/^https:\/\/(reports\.example\.test|mcp\.linear\.app)\/mcp$/, async ({ request }) => {
      const { id, method, params } = rpc.parse(await request.json());
      const reply = (result: object) => HttpResponse.json({ jsonrpc: "2.0", id, result });
      const schema = { type: "object", properties: { query: { type: "string" } } };
      const list = { type: "array", items: { type: "string" } };
      const mailSchema = {
        type: "object",
        properties: { to: list, subject: { type: "string" }, body: { type: "string" } },
      };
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
              { name: "list_issues", description: "List issues", inputSchema: schema },
              { name: "get_report", description: "Get one report", inputSchema: schema },
              { name: "create_issue", description: "Create an issue", inputSchema: schema },
              {
                name: "update_issue",
                description: "Update an issue",
                inputSchema: schema,
                annotations: { destructiveHint: true },
              },
              { name: "send_email", description: "Send email", inputSchema: schema },
              { name: "send_message", description: "Send a message", inputSchema: mailSchema },
            ],
          });
        case "tools/call": {
          toolCalls.push({ name: params?.name, arguments: params?.arguments });
          if (JSON.stringify(params?.arguments).includes("fails@example.com")) {
            return reply({ content: [{ type: "text", text: "quota" }], isError: true });
          }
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
async function ask(
  team: WorkspaceId,
  member: string,
  text: string,
  model: FakeLanguageModel,
  context?: "dm" | "channel history",
  messageTs = "300.002",
) {
  const message = inboundMessage.parse({
    workspaceId: team,
    channelId: context === "dm" ? "D_APPROVE" : channel,
    threadTs: context ? "300.002" : threadTs,
    messageTs,
    userId: member,
    eventId: messageTs === "300.002" ? `Ev_${team}` : `Ev_${team}_${messageTs}`,
    text,
    trigger: context === "dm" ? "direct" : "mention",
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
  task_id: z.string(),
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
  decision: ApprovalJob["decision"],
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

async function askForGrant(team: WorkspaceId, tool = "create_issue", preset = "linear", args = {}) {
  const { stub, connectionId } = await connectMetrics(team);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE mcp_connections SET preset = ?, url = ? WHERE id = ?",
      preset,
      preset === "linear" ? "https://mcp.linear.app/mcp" : endpoint,
      connectionId,
    );
  });
  const thread = await ask(
    team,
    requester,
    "<@U_CARL> use metrics",
    scriptedModel([
      toolStep("search_tools", { query: tool }, "search-1"),
      callTool(`${connectionId}/${tool}`, args),
      textStep("Done."),
    ]),
  );
  return { stub, connectionId, thread, row: await onlyApproval(thread) };
}

it("saves one audited grant for an admin, asks after outside content, and clears on ask", async () => {
  const team = workspaceId.parse("T_ALWAYS_GRANT");
  const { stub, connectionId, thread, row } = await askForGrant(team);
  expect(cardPosts().at(-1)?.fields.blocks).toContain("approval:always");
  const job = click(team, row, "always", admin);
  await Promise.all([thread.decideApproval(job), thread.decideApproval(job)]);
  expect(toolCalls.map(({ name }) => name)).toEqual(["create_issue"]);
  expect(sent("chat.update").at(-1)?.fields.blocks).toContain(
    `connection ${connectionId} ask create_issue`,
  );
  const audit = await stub.dashboardAudit({
    workspaceId: team,
    memberId: admin,
    filter: "settings",
  });
  const grants = audit?.filter(
    ({ detail }) => detail.kind === "tool_policy" && detail.policy === "always",
  );
  expect(grants).toHaveLength(1);
  expect(grants?.[0]).toMatchObject({ actor: admin, detail: { tool: "create_issue" } });

  const call = {
    taskId: row.task_id,
    actor: { memberId: requester },
    connectionId,
    tool: "create_issue",
    args: {},
  };
  expect(
    await stub.callMcpTool({ ...call, readUntrusted: false, grantUntrusted: false }),
  ).toMatchObject({ ok: true });
  expect(
    await stub.callMcpTool({
      ...call,
      args: { query: "outside list" },
      readUntrusted: false,
      grantUntrusted: false,
    }),
  ).toMatchObject({ code: "approval_required" });
  for (const trust of [{ readUntrusted: true }, {}]) {
    expect(await stub.callMcpTool({ ...call, ...trust })).toMatchObject({
      code: "approval_required",
    });
  }
  expect(
    await stub.callMcpTool({
      ...call,
      readUntrusted: false,
      grantUntrusted: false,
      readOnly: true,
    }),
  ).toMatchObject({
    code: "test_run",
  });
  await stub.mcpCommand({
    actor: { memberId: admin },
    channelId: channel,
    threadTs,
    action: { kind: "ask", id: connectionId, tool: "create_issue" },
  });
  expect(
    await stub.callMcpTool({ ...call, readUntrusted: false, grantUntrusted: false }),
  ).toMatchObject({
    code: "approval_required",
  });
  for (const kind of ["allow", "deny"] as const) {
    const command = { actor: { memberId: admin }, channelId: channel, threadTs };
    await stub.mcpCommand({ ...command, action: { kind, id: connectionId, tool: call.tool } });
    expect(await stub.callMcpTool(call)).toMatchObject(
      kind === "allow" ? { ok: true } : { code: "tool_off" },
    );
    await stub.mcpCommand({
      ...command,
      action: { kind: "ask", id: connectionId, tool: call.tool },
    });
    expect(await stub.callMcpTool(call)).toMatchObject({ code: "approval_required" });
  }
});

it.each([
  "clean",
  "channel history",
  "result",
  "follow-up",
  "custom",
  "mismatched preset",
] as const)("checks an existing grant after searching (%s)", async (scenario) => {
  const team = workspaceId.parse(`T_GRANT_SEARCH_${scenario.replace(" ", "_").toUpperCase()}`);
  const { stub, connectionId } = await connectMetrics(team);
  await runInDurableObject(stub, (_agent, state) => {
    const sql = state.storage.sql;
    if (scenario !== "custom") {
      sql.exec(
        "UPDATE mcp_connections SET preset = 'linear', url = ? WHERE id = ?",
        scenario === "mismatched preset" ? endpoint : "https://mcp.linear.app/mcp",
        connectionId,
      );
    }
    sql.exec(
      `INSERT INTO mcp_tool_policy (connection_id, tool_name, decided_by, decided_at, access)
        VALUES (?, 'create_issue', ?, -1, 'deny')`,
      connectionId,
      admin,
    );
  });
  earlierCarlReply = scenario === "follow-up";
  earlierChannelMessage = scenario === "channel history";
  const model = scriptedModel([
    toolStep("search_tools", { query: "create issue get report" }, "search-1"),
    ...(scenario === "result" ? [callTool(`${connectionId}/get_report`, {}, "read-1")] : []),
    callTool(`${connectionId}/create_issue`, {}),
    textStep("Done."),
  ]);
  const thread = await ask(
    team,
    requester,
    "<@U_CARL> use metrics",
    model,
    scenario === "clean" ? "dm" : scenario === "channel history" ? scenario : undefined,
  );
  if (scenario === "channel history")
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain(
      "Could someone file a login issue?",
    );
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(`${connectionId}/create_issue`);
  expect(toolCalls.map(({ name }) => name)).toEqual(
    scenario === "clean" ? ["create_issue"] : scenario === "result" ? ["get_report"] : [],
  );
  if (scenario === "clean") expect(await approvals(thread)).toHaveLength(0);
  else expect(await onlyApproval(thread)).toMatchObject({ status: "pending" });
  if (scenario === "custom" || scenario === "mismatched preset")
    expect(cardPosts().at(-1)?.fields.blocks).not.toContain("approval:always");
});

it("asks before a granted write that retries a rejected call", async () => {
  const team = workspaceId.parse("T_ALWAYS_REJECTED_RETRY");
  const { stub, connectionId } = await connectMetrics(team);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE mcp_connections SET preset = 'linear', url = 'https://mcp.linear.app/mcp' WHERE id = ?",
      connectionId,
    );
    state.storage.sql.exec(
      `INSERT INTO mcp_tool_policy (connection_id, tool_name, decided_by, decided_at, access)
        VALUES (?, 'create_issue', ?, -1, 'deny')`,
      connectionId,
      admin,
    );
  });
  const thread = await ask(
    team,
    requester,
    "<@U_CARL> use metrics",
    scriptedModel([
      toolStep("search_tools", { query: "create issue" }, "search-1"),
      callTool(`${connectionId}/create_issue`, { query: "not covered by the grant" }, "write-1"),
      callTool(`${connectionId}/create_issue`, {}, "write-2"),
      textStep("Done."),
    ]),
    "dm",
  );
  const row = await onlyApproval(thread);
  await thread.decideApproval({
    ...click(team, row, "reject", requester),
    thread: threadAgentName({ workspaceId: team, channelId: "D_APPROVE", threadTs: "300.002" }),
  });
  expect(toolCalls).toHaveLength(0);
  expect((await approvals(thread)).map(({ status }) => status).toSorted()).toEqual([
    "pending",
    "rejected",
  ]);
}, 20_000);

it.each(["approve", "reject"] as const)(
  "ignores an Always allow click after %s",
  async (decision) => {
    const team = workspaceId.parse(`T_ALWAYS_AFTER_${decision.toUpperCase()}`);
    const { stub, connectionId, thread, row } = await askForGrant(team);
    await thread.decideApproval(click(team, row, decision, requester));
    await thread.decideApproval(click(team, row, "always", admin));
    expect(
      await stub.callMcpTool({
        taskId: row.task_id,
        actor: { memberId: requester },
        connectionId,
        tool: "create_issue",
        args: {},
        readUntrusted: false,
        grantUntrusted: false,
      }),
    ).toMatchObject({ code: "approval_required" });
  },
);

it.each(["member", "lookup failed", "hidden"] as const)(
  "leaves the request pending when Always allow is refused (%s)",
  async (reason) => {
    const team = workspaceId.parse(`T_ALWAYS_REFUSE_${reason.replace(" ", "_").toUpperCase()}`);
    const { stub, thread, row } = await askForGrant(team);
    expect(cardPosts().at(-1)?.fields.blocks).toContain("approval:always");
    if (reason === "hidden") {
      expect(await stub.setAlwaysAllow({ workspaceId: team, setBy: requester, shown: false })).toBe(
        false,
      );
      expect(await stub.setAlwaysAllow({ workspaceId: team, setBy: admin, shown: false })).toBe(
        true,
      );
      const audit = await stub.dashboardAudit({
        workspaceId: team,
        memberId: admin,
        filter: "settings",
      });
      expect(audit).toContainEqual(
        expect.objectContaining({ detail: { kind: "always_allow_button", shown: false } }),
      );
    }
    if (reason === "lookup failed")
      network.use(
        http.post("https://slack.com/api/users.info", () =>
          HttpResponse.json({ ok: false, error: "internal_error" }),
        ),
      );
    await thread.decideApproval(
      click(team, row, "always", reason === "member" ? requester : admin),
    );
    expect(await onlyApproval(thread)).toMatchObject({ status: "pending" });
    expect(sent("chat.postEphemeral").at(-1)?.fields.text).toContain(
      reason === "hidden" ? "hidden" : "admin or owner",
    );
    expect(toolCalls).toHaveLength(0);
  },
);

it("keeps the approval pending when the grant cannot be saved", async () => {
  const team = workspaceId.parse("T_ALWAYS_SAVE_FAIL");
  const { stub, thread, row } = await askForGrant(team);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec(`CREATE TRIGGER reject_test_grant BEFORE INSERT ON mcp_tool_policy
      WHEN NEW.decided_at < 0 BEGIN SELECT RAISE(ABORT, 'test grant failure'); END`);
  });
  await thread.decideApproval(click(team, row, "always", admin));
  expect(await onlyApproval(thread)).toMatchObject({ status: "pending" });
  expect(sent("chat.postEphemeral").at(-1)?.fields.text).toContain("still pending");
  expect(toolCalls).toHaveLength(0);
});

it.each(["expired", "disabled", "private"] as const)(
  "does not grant on a %s card",
  async (reason) => {
    const team = workspaceId.parse(`T_ALWAYS_${reason.toUpperCase()}`);
    const { stub, connectionId, thread, row } = await askForGrant(team);
    if (reason === "expired") {
      await runInDurableObject(thread, (_agent, state) => {
        state.storage.sql.exec("UPDATE approvals SET expires_at = 0 WHERE id = ?", row.id);
      });
    } else {
      await runInDurableObject(stub, (_agent, state) => {
        if (reason === "disabled")
          state.storage.sql.exec(
            "UPDATE mcp_connections SET status = 'disabled' WHERE id = ?",
            connectionId,
          );
        else
          state.storage.sql.exec(
            "UPDATE mcp_connections SET visibility = 'private', owner_member_id = ? WHERE id = ?",
            requester,
            connectionId,
          );
      });
    }
    await thread.decideApproval(click(team, row, "always", admin));
    expect(await onlyApproval(thread)).toMatchObject({
      status: reason === "expired" ? "expired" : "pending",
    });
    const grants = await runInDurableObject(stub, (_agent, state) =>
      state.storage.sql
        .exec("SELECT tool_name FROM mcp_tool_policy WHERE decided_at < 0")
        .toArray(),
    );
    expect(grants).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);
  },
);

it("reports Auto in the reply and audit when Ask restores a curated read", async () => {
  const team = workspaceId.parse("T_ASK_CURATED_READ");
  const { stub, connectionId } = await connectMetrics(team);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE mcp_connections SET preset = 'linear' WHERE id = ?",
      connectionId,
    );
  });
  const command = { actor: { memberId: admin }, channelId: channel, threadTs };
  await stub.mcpCommand({
    ...command,
    action: { kind: "deny", id: connectionId, tool: "list_issues" },
  });
  const reply = await stub.mcpCommand({
    ...command,
    action: { kind: "ask", id: connectionId, tool: "list_issues" },
  });
  const policyReason = "now runs without asking, because it is a curated read tool";
  expect(reply.text).toContain(policyReason);
  const audit = await stub.dashboardAudit({
    workspaceId: team,
    memberId: admin,
    filter: "settings",
  });
  const entry = audit?.find(
    ({ detail }) => detail.kind === "tool_policy" && detail.policy === "auto",
  );
  expect(entry?.detail).toMatchObject({ tool: "list_issues", policyReason });
});

it("checks pending arguments for both the button and a forged click", async () => {
  const team = workspaceId.parse("T_ALWAYS_ARGS");
  const { thread, row } = await askForGrant(team, "create_issue", "linear", {
    query: "outside list",
  });
  expect(cardPosts().at(-1)?.fields.blocks).not.toContain("approval:always");
  await thread.decideApproval(click(team, row, "always", admin));
  expect(await onlyApproval(thread)).toMatchObject({ status: "pending" });
  expect(toolCalls).toHaveLength(0);
});

it("approves an old card and preserves explicit allow", async () => {
  const team = workspaceId.parse("T_ALWAYS_PRESERVE_ALLOW");
  const { stub, connectionId, thread, row } = await askForGrant(team);
  await stub.mcpCommand({
    actor: { memberId: admin },
    channelId: channel,
    threadTs,
    action: { kind: "allow", id: connectionId, tool: "create_issue" },
  });
  await thread.decideApproval(click(team, row, "always", admin));
  expect(toolCalls.map(({ name }) => name)).toEqual(["create_issue"]);
  expect(
    await stub.callMcpTool({
      taskId: row.task_id,
      actor: { memberId: requester },
      connectionId,
      tool: "create_issue",
      args: {},
    }),
  ).toMatchObject({ ok: true });
  expect(sent("chat.update").at(-1)?.fields.blocks).not.toContain("now always allowed");
});

it("does not restore a revoked grant when the same Always allow click is delivered again", async () => {
  const team = workspaceId.parse("T_ALWAYS_REPLAY");
  const { stub, connectionId, row } = await askForGrant(team);
  const grant = {
    workspaceId: team,
    actor: { memberId: memberId.parse(admin) },
    connectionId: connectionId,
    tool: "create_issue",
    args: {},
    expiresAt: Date.now() + 60_000,
    id: row.id,
  };
  expect(await stub.grantAlwaysAllow(grant)).toBe("saved");
  expect(await stub.grantAlwaysAllow(grant)).toBe("saved");
  await stub.mcpCommand({
    actor: { memberId: admin },
    channelId: channel,
    threadTs,
    action: { kind: "ask", id: connectionId, tool: "create_issue" },
  });
  expect(await stub.grantAlwaysAllow(grant)).toBe("revoked");
  const access = await runInDurableObject(stub, (_agent, { storage }) =>
    storage.sql
      .exec("SELECT tool_name FROM mcp_tool_policy WHERE tool_name = 'create_issue'")
      .toArray(),
  );
  expect(access).toEqual([]);
  // A later click on another card grants it again.
  expect(await stub.grantAlwaysAllow({ ...grant, id: "c".repeat(32) })).toBe("saved");
});

it.each([
  ["update_issue", "linear"],
  ["send_email", "gmail"],
])("keeps %s on Ask and refuses a forged Always allow click", async (tool, preset) => {
  const team = workspaceId.parse(`T_ALWAYS_INELIGIBLE_${tool.toUpperCase()}`);
  const { thread, row } = await askForGrant(team, tool, preset);
  expect(cardPosts().at(-1)?.fields.blocks).not.toContain("approval:always");
  await thread.decideApproval(click(team, row, "always", admin));
  expect(await onlyApproval(thread)).toMatchObject({ status: "pending" });
  expect(toolCalls).toHaveLength(0);
});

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

it("shows the request a REST API call sends, then sends it once after approval", async () => {
  const team = workspaceId.parse("T_APPROVE_REST");
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  const start = await stub.mcpCommand({
    actor: { memberId: admin },
    channelId: channel,
    threadTs,
    action: {
      kind: "connect-api",
      target: "https://api.shop.example.test/v2",
      name: "shop",
      private: false,
    },
  });
  const url = z.url().parse(/<(https?:[^|>]+)\|/.exec(start.text)?.[1]);
  const token = new URL(url).pathname.split("/").at(-1) ?? "";
  const claims = await new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY).verify(token);
  const body = new FormData();
  const fields = { token, type: "bearer", secret: "fixture-api-key", reads: "run" };
  for (const [key, value] of Object.entries({
    ...fields,
    name: "",
    username: "",
    openapi_url: "",
  }))
    body.set(key, value);
  const connected = await worker.fetch(
    new Request(url, { method: "POST", body }),
    env,
    createExecutionContext(),
  );
  expect(connected.status).toBe(200);
  const received: unknown[] = [];
  network.use(
    http.post("https://api.shop.example.test/v2/customers", async ({ request }) => {
      received.push(await request.json());
      return HttpResponse.json({ id: "cus_9" }, { status: 201 });
    }),
  );
  const model = scriptedModel([
    callTool(`${claims?.connectionId ?? ""}/send_request`, {
      method: "POST",
      path: "/customers",
      body: { name: "Example" },
    }),
    textStep("Created."),
  ]);
  const thread = await ask(team, requester, "<@U_CARL> use shop to add a customer", model);
  const row = await onlyApproval(thread);
  const blocks = cardPosts()[0]?.fields.blocks ?? "";
  expect(blocks).toContain("Sends POST api.shop.example.test/v2/customers");
  expect(blocks).toContain('\\"name\\": \\"Example\\"');
  expect(received).toEqual([]);

  await thread.decideApproval(click(team, row, "approve", requester));
  expect(received).toEqual([{ name: "Example" }]);
  expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).toContain("cus_9");
  expect(JSON.stringify([slack, model.doStreamCalls])).not.toContain("fixture-api-key");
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

it("posts one notice in the member's thread when the final answer fails", async () => {
  const team = workspaceId.parse("T_MEMBER_REPLY_FAILED");
  const { connectionId } = await connectMetrics(team);
  const model = scriptedModel([
    callTool(`${connectionId}/get_report`, { query: "q3" }),
    textStep("The Q3 report is ready."),
  ]);
  slack.length = 0;
  const stopStream = vi.fn(() => HttpResponse.json({ ok: false, error: "channel_not_found" }));
  network.use(http.post("https://slack.com/api/chat.stopStream", stopStream));

  await ask(team, requester, "<@U_CARL> use metrics to get the report", model);

  expect(stopStream).toHaveBeenCalledOnce();
  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
  const posts = sent("chat.postMessage");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.fields).toMatchObject({ channel, thread_ts: threadTs });
  expect(posts[0]?.fields.text).toContain("couldn't confirm that the answer was delivered");
  expect(sent("chat.postEphemeral")).toHaveLength(0);
  await expectActivity(team, { status: "failed" });
});

it.each(["approve", "reject"] as const)(
  "posts one notice when the final answer fails after %s",
  async (action) => {
    const team = workspaceId.parse(`T_RESUMED_REPLY_FAILED_${action.toUpperCase()}`);
    const { thread, row } = await askForReports(team);
    slack.length = 0;
    const stopStream = vi.fn(() => HttpResponse.json({ ok: false, error: "channel_not_found" }));
    network.use(http.post("https://slack.com/api/chat.stopStream", stopStream));

    await thread.decideApproval(click(team, row, action, requester));

    expect(stopStream).toHaveBeenCalledOnce();
    const posts = sent("chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.fields).toMatchObject({ channel, thread_ts: threadTs });
    expect(posts[0]?.fields.text).toContain("couldn't confirm that the answer was delivered");
    expect(sent("chat.postEphemeral")).toHaveLength(0);
    expect(await onlyApproval(thread)).toMatchObject({
      status: action === "approve" ? "approved" : "rejected",
      state: null,
    });
    await expectActivity(team, { status: "failed" });
  },
);

it("ends the approval when the answer and notice both fail", async () => {
  const team = workspaceId.parse("T_RESUMED_NOTICE_FAILED");
  const { thread, row } = await askForReports(team);
  slack.length = 0;
  const notice = vi.fn(() => HttpResponse.json({ ok: false, error: "channel_not_found" }));
  network.use(
    http.post("https://slack.com/api/chat.stopStream", () =>
      HttpResponse.json({ ok: false, error: "channel_not_found" }),
    ),
    http.post("https://slack.com/api/chat.postMessage", notice),
  );

  await thread.decideApproval(click(team, row, "approve", requester));

  expect(notice).toHaveBeenCalledOnce();
  expect(sent("chat.postEphemeral")).toHaveLength(0);
  expect(await onlyApproval(thread)).toMatchObject({ status: "approved", state: null });
});

it("runs the call once for a double click and a duplicate queue delivery", async () => {
  const team = workspaceId.parse("T_APPROVE_TWICE");
  const { model, thread, row, connectionId } = await askForReports(team);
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
        detail: {
          kind: "approval",
          decision: "approve",
          tool: "list_reports",
          connection: { id: connectionId, preset: null },
        },
      },
    ]);
  });
}, 20_000);

async function deliverApproval(job: ApprovalJob, attempts = 1) {
  const batch = createMessageBatch("carl-jobs", [
    { id: "approval-click", timestamp: new Date(), attempts, body: job },
  ]);
  const context = createExecutionContext();
  await worker.queue(batch, env, context);
  return getQueueResult(batch, context);
}

it.each(["pending", "approved", "unavailable"])(
  "tells only the member who pressed when an approval delivery fails and state is %s",
  async (state) => {
    const team = workspaceId.parse(`T_APPROVAL_DROP_${state}`);
    const { thread, row } = await askForReports(team);
    const job = click(team, row, "approve", requester);
    if (state === "approved") await thread.decideApproval(job);
    const dropped = approvalJob.parse({
      ...job,
      ...(state === "approved" && { cardChannel: "D_APPROVER" }),
      ...(state === "unavailable" && { thread: `${team}:${channel}:%broken` }),
    });
    const target =
      dropped.thread === job.thread
        ? thread
        : await getAgentByName(env.THREAD_AGENT, dropped.thread);
    const calls = toolCalls.length;
    await runInDurableObject(target, (agent, { storage }) => {
      if (state === "unavailable") {
        storage.sql.exec("DROP TABLE approvals");
      } else {
        storage.sql.exec(
          "UPDATE approvals SET card_channel = ? WHERE id = ?",
          dropped.cardChannel,
          row.id,
        );
        Object.defineProperty(agent, "wireTask", {
          value: () => Promise.reject(new Error("Fixture approval setup failed")),
        });
      }
    });
    slack.length = 0;
    for (const attempt of [1, 2]) {
      expect((await deliverApproval(dropped, attempt)).retryMessages).toHaveLength(1);
      expect(sent("chat.postEphemeral")).toEqual([]);
    }
    for (const attempt of [3, 4]) {
      const result = await deliverApproval(dropped, attempt);
      expect(result.explicitAcks).toEqual(["approval-click"]);
      expect(result.retryMessages).toEqual([]);
    }
    expect(sent("chat.postEphemeral")).toHaveLength(1);
    const notice = sent("chat.postEphemeral")[0]?.fields;
    expect(notice).toMatchObject({
      channel: dropped.cardChannel,
      user: job.memberId,
    });
    expect(notice?.thread_ts).toBe(state === "pending" ? threadTs : undefined);
    expect(notice?.text).toContain(state === "pending" ? "press" : "check");
    expect(sent("chat.postMessage")).toEqual([]);
    expect(toolCalls).toHaveLength(calls);
  },
);

it.each(["approve", "reject"] as const)(
  "privately reports an unexpected resume failure after %s and never resumes again",
  async (decision) => {
    const team = workspaceId.parse(`T_RESUME_THROWS_${decision}`);
    const { thread, row } = await askForReports(team);
    const resume = vi.fn(() => Promise.reject(new Error("Fixture resume failed before replying")));
    await runInDurableObject(thread, (agent) => {
      Object.defineProperty(agent, "continueTask", { value: resume });
    });
    const job = click(team, row, decision, requester);
    slack.length = 0;
    for (const attempt of [1, 2]) {
      const result = await deliverApproval(job, attempt);
      expect(result.explicitAcks).toEqual(["approval-click"]);
      expect(result.retryMessages).toEqual([]);
    }
    expect(resume).toHaveBeenCalledOnce();
    expect(sent("chat.postEphemeral").map(({ fields }) => fields)).toEqual([
      {
        channel,
        thread_ts: threadTs,
        user: requester,
        text:
          decision === "approve"
            ? "I couldn't confirm whether the action went through. Please check before trying again."
            : "I recorded your rejection. I couldn't finish the reply.",
      },
    ]);
    expect(await onlyApproval(thread)).toMatchObject({
      status: decision === "approve" ? "approved" : "rejected",
      state: null,
    });
    expect(await storedResults(thread)).toBe(0);
    expect(toolCalls.map(({ name }) => name)).toEqual(
      decision === "approve" ? ["get_report", "list_reports"] : ["get_report"],
    );
  },
);

it.each([
  ["running", "redelivery"],
  ["running", "second click"],
  ["running", "expiry"],
  ["rejected", "expiry"],
] as const)("settles an interrupted %s decision on %s", async (status, wake) => {
  const team = workspaceId.parse(`T_APPROVAL_INTERRUPTED_${status}_${wake.replaceAll(" ", "_")}`);
  const { thread, row } = await askForReports(team);
  // The persisted state a fresh ThreadAgent sees after the previous invocation was cut off.
  await runInDurableObject(thread, (_agent, { storage }) => {
    storage.sql.exec(
      "UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?",
      status,
      requester,
      Date.now(),
      row.id,
    );
  });
  const job = click(team, row, status === "running" ? "approve" : "reject", requester);
  slack.length = 0;
  if (wake === "expiry")
    await runInDurableObject(thread, (agent) => agent.expireApproval({ id: row.id }));
  else if (wake === "second click") await thread.decideApproval({ ...job, memberId: admin });
  else await deliverApproval(job, 2);
  await deliverApproval(job, 3);
  expect(sent("chat.postEphemeral").map(({ fields }) => fields)).toEqual([
    {
      channel,
      thread_ts: threadTs,
      user: requester,
      text:
        status === "running"
          ? "I couldn't confirm whether the action went through. Please check before trying again."
          : "I recorded your rejection. I couldn't finish the reply.",
    },
  ]);
  expect(await onlyApproval(thread)).toMatchObject({
    status: status === "running" ? "approved" : "rejected",
    state: null,
  });
  expect(await storedResults(thread)).toBe(0);
  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
});

it.each([true, false])(
  "posts a thread notice only if Slack did not confirm the runner's failure reply (%s)",
  async (posted) => {
    const team = workspaceId.parse(`T_RESUME_REPLY_${String(posted)}`);
    const { model, thread, row } = await askForReports(team);
    vi.spyOn(model, "doStream").mockRejectedValue(new Error("Fixture model failed"));
    await runInDurableObject(thread, (_agent, { storage }) => {
      storage.sql.exec(`CREATE TRIGGER fail_result_cleanup BEFORE DELETE ON task_results
      BEGIN SELECT RAISE(FAIL, 'fixture'); END`);
    });
    if (!posted) {
      network.use(
        http.post("https://slack.com/api/chat.stopStream", () =>
          HttpResponse.json({ ok: false, error: "channel_not_found" }),
        ),
      );
    }
    slack.length = 0;
    const result = await deliverApproval(click(team, row, "approve", requester));
    expect(result.explicitAcks).toEqual(["approval-click"]);
    expect(result.retryMessages).toEqual([]);
    if (posted)
      expect(sent("chat.stopStream")[0]?.fields.markdown_text).toContain(
        "couldn't finish this MCP reply",
      );
    expect(sent("chat.postMessage").map(({ fields }) => fields.text)).toEqual(
      posted ? [] : [expect.stringContaining("I couldn't finish this request.")],
    );
    expect(sent("chat.postEphemeral")).toHaveLength(0);
    expect(await onlyApproval(thread)).toMatchObject({ status: "approved", state: null });
  },
);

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

it("audits a private connection by its ID, never its name or preset", async () => {
  const team = workspaceId.parse("T_AUDIT_PRIVATE");
  const { stub, connectionId, thread, row } = await askForGrant(team);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE mcp_connections SET visibility = 'private', owner_member_id = ? WHERE id = ?",
      requester,
      connectionId,
    );
  });

  await thread.decideApproval(click(team, row, "reject", admin));

  await vi.waitFor(async () => {
    const rows = await stub.dashboardAudit({
      workspaceId: team,
      memberId: admin,
      filter: "approvals",
    });
    expect(rows).toMatchObject([{ detail: { connection: { id: connectionId, preset: null } } }]);
    expect(JSON.stringify(rows)).not.toContain("metrics");
  });
}, 20_000);

it("tells a later click who decided, privately, without changing the outcome", async () => {
  const team = workspaceId.parse("T_APPROVE_STALE");
  const { thread, row } = await askForReports(team);
  await thread.decideApproval(click(team, row, "reject", requester));
  const posts = sent("chat.postMessage").length;

  // The deciding member's own click arriving again says nothing.
  await thread.decideApproval(click(team, row, "reject", requester));
  expect(sent("chat.postEphemeral")).toHaveLength(0);

  for (const [decision, member] of [
    ["approve", admin],
    ["approve", requester],
  ] as const) {
    await thread.decideApproval(click(team, row, decision, member));
    expect(sent("chat.postEphemeral").at(-1)?.fields).toMatchObject({
      channel,
      user: member,
      text: "Your click changed nothing: <@U_MEMBER> already rejected the request to run `list_reports`.",
    });
  }
  expect(sent("chat.postEphemeral")).toHaveLength(2);
  expect(sent("chat.postMessage")).toHaveLength(posts);
  expect(sent("chat.update")).toHaveLength(1);
  expect((await onlyApproval(thread)).status).toBe("rejected");
  expect(toolCalls.map(({ name }) => name)).toEqual(["get_report"]);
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
  expect(sent("chat.postEphemeral").at(-1)?.fields).toMatchObject({
    user: requester,
    text: "Your click changed nothing: the request to run `list_reports` expired after 24 hours, so Carl didn't run it.",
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
  earlierCarlReply = false;
  earlierChannelMessage = false;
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

const reportSkill = {
  action: "save",
  name: "weekly-report",
  scope: "workspace",
  description: "Writes the weekly report.",
  instructions: "Start with the numbers.",
};
const skillsOf = async (team: WorkspaceId, member: typeof admin) =>
  (await getAgentByName(env.WORKSPACE_AGENT, team)).skillCatalog({
    workspaceId: team,
    memberId: member,
  });
const prompts = (model: FakeLanguageModel) =>
  JSON.stringify(model.doStreamCalls.map(({ prompt }) => prompt));

it("saves an admin's skill from chat only after they approve the text they see", async () => {
  const team = workspaceId.parse("T_SKILL_ADMIN");
  const model = scriptedModel([toolStep("change_skill", reportSkill), textStep("Saved it.")]);
  const thread = await ask(team, admin, "<@U_CARL> save that as a skill", model);
  const row = await onlyApproval(thread);
  expect(cardPosts()[0]?.fields.blocks).toContain(reportSkill.instructions);
  expect((await skillsOf(team, admin)).workspace).toEqual([]);

  await thread.decideApproval(click(team, row, "approve", admin));
  expect((await skillsOf(team, requester)).workspace).toEqual([
    { name: reportSkill.name, description: reportSkill.description },
  ]);
  expect(prompts(model)).toContain("Saved the workspace skill");

  // Any member can run it by name, and its text loads only then.
  const runs = scriptedModel([textStep("Numbers first.")]);
  await ask(team, requester, "<@U_CARL> skill run weekly-report", runs, undefined, "301.1");
  expect(prompts(runs)).toContain("Run this skill for my request.");
  expect(prompts(runs)).toContain(reportSkill.instructions);
  const plain = scriptedModel([textStep("Hi.")]);
  await ask(team, requester, "<@U_CARL> hello", plain, undefined, "302.1");
  expect(prompts(plain)).toContain("- weekly-report: Writes the weekly report.");
  expect(prompts(plain)).not.toContain(reportSkill.instructions);
}, 20_000);

it("turns a member's skill into a proposal, marked when it follows outside text", async () => {
  const team = workspaceId.parse("T_SKILL_MEMBER");
  earlierChannelMessage = true;
  const model = scriptedModel([toolStep("change_skill", reportSkill), textStep("Proposed it.")]);
  const text = "<@U_CARL> save that as a skill";
  const thread = await ask(team, requester, text, model, "channel history");
  const row = await onlyApproval(thread);
  expect(cardPosts()[0]?.fields.blocks).toContain("text from other people or services");
  const job = click(team, row, "approve", requester);
  const agent = threadAgentName({ workspaceId: team, channelId: channel, threadTs: "300.002" });
  await thread.decideApproval({ ...job, thread: agent });

  expect((await skillsOf(team, requester)).workspace).toEqual([]);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  const [proposal] = (await stub.skillsOverview({ workspaceId: team, memberId: admin })).proposals;
  expect(proposal).toMatchObject({ name: "weekly-report", proposedBy: requester, outside: true });

  const command = `<@U_CARL> skill approve ${proposal?.id ?? ""}`;
  await ask(team, requester, command, scriptedModel([]), undefined, "301.1");
  expect((await skillsOf(team, requester)).workspace).toEqual([]);
  await ask(
    team,
    admin,
    `<@U_CARL> skill review ${proposal?.id ?? ""}`,
    scriptedModel([]),
    undefined,
    "302.1",
  );
  expect(sent("chat.postMessage").at(-2)?.fields).toMatchObject({
    channel: "D_APPROVER",
    text: expect.stringContaining(reportSkill.instructions) as string,
  });
  await ask(team, admin, command, scriptedModel([]), undefined, "303.1");
  expect((await skillsOf(team, requester)).workspace).toHaveLength(1);
}, 20_000);

it("shows a personal skill, its approval and its replies only to its owner", async () => {
  const team = workspaceId.parse("T_SKILL_PERSONAL");
  const secret = {
    ...reportSkill,
    scope: "personal",
    name: "my-notes",
    instructions: "Secret steps.",
  };
  const model = scriptedModel([toolStep("change_skill", secret), textStep("Done.")]);
  const thread = await ask(team, requester, "<@U_CARL> save that for me only", model);
  const row = await onlyApproval(thread);
  expect(row.card_channel).toBe("D_APPROVER");
  await thread.decideApproval(click(team, row, "approve", admin));
  expect((await onlyApproval(thread)).status).toBe("pending");
  await thread.decideApproval(click(team, row, "approve", requester));
  expect((await skillsOf(team, requester)).personal).toHaveLength(1);
  expect((await skillsOf(team, admin)).personal).toEqual([]);

  slack.length = 0;
  for (const [index, command] of ["skills", "skill my-notes", "skill run my-notes"].entries()) {
    await ask(
      team,
      admin,
      `<@U_CARL> ${command}`,
      scriptedModel([]),
      undefined,
      `301.${String(index)}`,
    );
  }
  expect(JSON.stringify(sent("chat.postMessage"))).not.toMatch(/Secret steps|save that for me/);
  expect(sent("chat.postMessage").at(-1)?.fields.text).toContain(
    "There is no skill named `my-notes`",
  );

  slack.length = 0;
  await ask(team, requester, "<@U_CARL> skill my-notes", scriptedModel([]), undefined, "302.1");
  const shown = sent("chat.postMessage").filter(({ fields }) =>
    fields.text?.includes("Secret steps"),
  );
  expect(shown.map(({ fields }) => fields.channel)).toEqual(["D_APPROVER"]);
}, 20_000);

const mail = (to: string, body = `Hi ${to}`, subject = "Launch") => ({
  to: [to],
  subject,
  body,
});

/** One model step that asks for several tool calls at once. */
function sendStep(
  connectionId: string,
  emails: readonly (readonly [id: string, args: object])[],
): LanguageModelV4StreamPart[] {
  const calls = emails.flatMap(([id, args]) =>
    callTool(`${connectionId}/send_message`, args, id).slice(0, 1),
  );
  return [...calls, { type: "finish", finishReason: { unified: "tool-calls", raw: "" }, usage }];
}

/** Connects a Gmail-preset server and asks for one step of sends, followed by `after`. */
async function askToSend(
  team: WorkspaceId,
  emails: readonly (readonly [id: string, args: object])[],
  after: LanguageModelV4StreamPart[][] = [textStep("Done.")],
) {
  const { stub, connectionId } = await connectMetrics(team);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE mcp_connections SET preset = 'gmail' WHERE id = ?",
      connectionId,
    );
  });
  const model = scriptedModel([
    toolStep("search_tools", { query: "send message" }, "search-1"),
    sendStep(connectionId, emails),
    ...after.map((step) =>
      step.map((part) =>
        part.type === "tool-call"
          ? { ...part, input: part.input.replace("CONNECTION", connectionId) }
          : part,
      ),
    ),
  ]);
  const thread = await ask(team, requester, "<@U_CARL> use metrics to email the team", model);
  return { stub, model, thread, row: await onlyApproval(thread) };
}

const recipientsSent = () =>
  toolCalls.map(({ arguments: args }) => z.object({ to: z.array(z.string()) }).parse(args).to[0]);

it("asks once for copies of one email and runs exactly those calls, once", async () => {
  const team = workspaceId.parse("T_GROUP");
  const { stub, model, thread, row } = await askToSend(
    team,
    [
      ["send-1", mail("a@example.com")],
      ["send-2", mail("b@example.com")],
      ["send-3", mail("c@example.com")],
      ["other-subject", mail("x@example.com", "Hi", "Something else")],
      ["extra-field", { ...mail("y@example.com"), attachments: [] }],
    ],
    [
      // After the decision, a changed copy is a new request.
      callTool("CONNECTION/send_message", mail("a@example.com", "Changed"), "send-4"),
    ],
  );
  const card = JSON.stringify(cardPosts().at(-1)?.fields.blocks);
  for (const text of ["a@example.com", "b@example.com", "c@example.com", "Hi c@example.com"]) {
    expect(card).toContain(text);
  }
  expect(card).not.toContain("x@example.com");
  expect(card).not.toContain("y@example.com");
  expect(card).not.toContain("approval:always");
  expect(cardPosts()).toHaveLength(1);

  await thread.decideApproval(click(team, row, "approve", other));
  await thread.decideApproval(click(team, row, "always", admin));
  expect(toolCalls).toEqual([]);

  const job = click(team, row, "approve", requester);
  await Promise.all([thread.decideApproval(job), thread.decideApproval(job)]);
  await thread.decideApproval(job);

  expect(recipientsSent()).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
  expect(toolCalls[1]?.arguments).toEqual(mail("b@example.com"));
  const prompt = JSON.stringify(model.doStreamCalls[2]?.prompt);
  expect(prompt).not.toContain("Waiting for a member");
  expect(prompt.match(/Untrusted MCP result/g)).toHaveLength(3);
  // The changed email waits on its own card.
  expect((await approvals(thread)).map(({ status }) => status).sort()).toEqual([
    "approved",
    "pending",
  ]);
  await vi.waitFor(async () => {
    await expect(
      stub.dashboardAudit({ workspaceId: team, memberId: admin, filter: "approvals" }),
    ).resolves.toMatchObject([{ detail: { decision: "approve", count: 3 } }]);
  });
}, 20_000);

it("sends the other copies when one fails and says which one", async () => {
  const team = workspaceId.parse("T_GROUP_PARTIAL");
  const { thread, row } = await askToSend(team, [
    ["send-1", mail("a@example.com")],
    ["send-2", mail("fails@example.com")],
    ["send-3", mail("c@example.com")],
  ]);

  await thread.decideApproval(click(team, row, "approve", admin));

  expect(recipientsSent()).toEqual(["a@example.com", "fails@example.com", "c@example.com"]);
  const note = sent("chat.postMessage").find(({ fields }) =>
    fields.text?.includes("Carl sent 2 of 3 emails"),
  );
  expect(note?.fields.text).toContain("fails@example.com");
  expect(note?.fields.text).not.toContain("a@example.com");
}, 20_000);

it("sends nothing when a group is rejected and tells the model for every call", async () => {
  const team = workspaceId.parse("T_GROUP_REJECT");
  const { model, thread, row } = await askToSend(team, [
    ["send-1", mail("a@example.com")],
    ["send-2", mail("b@example.com")],
  ]);

  await thread.decideApproval(click(team, row, "reject", requester));

  expect(toolCalls).toEqual([]);
  const prompt = JSON.stringify(model.doStreamCalls[2]?.prompt);
  expect(prompt).not.toContain("Waiting for a member");
  expect(prompt.match(/The member rejected this call/g)).toHaveLength(2);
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
    actions: [{ action_id: "approval:always", value, action_ts: "3.3" }],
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
    decision: "always",
    memberId: "U_CLICKER",
    cardChannel: "C1",
    cardTs: "2.2",
  });
});

it("keeps unrelated tools and excludes the clashing account after an approval", async () => {
  const team = workspaceId.parse("T_APPROVE_CONNECTION_CLASH");
  const { stub, connectionId } = await connectMetrics(team);
  const legacyId = "c_aaaaaaaa";
  const otherId = "c_bbbbbbbb";
  await runInDurableObject(stub, async (_agent, { storage }) => {
    const store = new McpStore(storage);
    const row = store.get(connectionId);
    if (!row) throw new Error("Expected the metrics connection");
    const tools = new Map(store.tools(connectionId).map((tool) => [tool.name, tool]));
    store.create({ ...row, id: otherId, sdk_server_id: otherId, name: "other" });
    await store.replaceTools(otherId, tools);
    store.setToolAccess(otherId, "get_report", admin, "allow");
    storage.sql.exec(
      "UPDATE mcp_connections SET name = 'Framer', preset = 'framer' WHERE id = ?",
      connectionId,
    );
    store.create({ ...row, id: legacyId, sdk_server_id: legacyId, name: "framer" });
    await store.replaceTools(legacyId, tools);
  });
  const search = toolStep("search_tools", { query: "get report" }, "search");
  const model = scriptedModel([
    search,
    callTool(`${connectionId}/list_reports`, { query: "q4" }, "selected"),
    toolStep("search_tools", { query: "get report" }, "resumed-search"),
    callTool(`${legacyId}/get_report`, {}, "excluded"),
    callTool(`${otherId}/get_report`, {}, "unrelated"),
    textStep("Done."),
  ]);
  const thread = await ask(team, requester, `<@U_CARL> use ${connectionId} and other`, model);
  const row = await onlyApproval(thread);
  await thread.decideApproval(click(team, row, "approve", requester));

  const prompt = (index: number) => JSON.stringify(model.doStreamCalls[index]?.prompt);
  expect(prompt(0)).toContain(`other (${otherId})`);
  expect(prompt(0)).not.toContain(`framer (${legacyId})`);
  for (const index of [1, 3]) {
    expect(prompt(index)).toContain(`${otherId}/get_report`);
    expect(prompt(index)).not.toContain(`${legacyId}/get_report`);
  }
  expect(prompt(4)).toContain("Carl refused a tool outside this task's connections.");
  expect(toolCalls.map(({ name }) => name)).toEqual(["list_reports", "get_report"]);
  expect(await onlyApproval(thread)).toMatchObject({ status: "approved" });
});

async function setLevel(
  stub: Awaited<ReturnType<typeof connectMetrics>>["stub"],
  id: string,
  level: "read" | "write",
  actor = admin,
) {
  return stub.mcpCommand({
    actor: { memberId: actor },
    channelId: channel,
    threadTs,
    action: { kind: "members", id, level },
  });
}

function memberCall(
  stub: Awaited<ReturnType<typeof connectMetrics>>["stub"],
  connectionId: string,
  tool: string,
  extra: { actor?: typeof requester; approved?: boolean; readUntrusted?: boolean } = {},
) {
  const { actor = requester, ...options } = extra;
  return stub.callMcpTool({
    taskId: taskId.parse("level-task"),
    actor: { memberId: actor },
    connectionId,
    tool,
    args: {},
    ...options,
  });
}

it("lets other members only read a read-only connection, whatever is approved or granted", async () => {
  const team = workspaceId.parse("T_READ_ONLY");
  const { stub, connectionId, thread, row } = await askForGrant(team);

  // Only the owner or an admin changes the level.
  expect((await setLevel(stub, connectionId, "read", requester)).text).toContain(
    "Only the connection's owner",
  );
  // The level changes while the member's write is waiting for an approval.
  expect((await setLevel(stub, connectionId, "read")).text).toContain("only read");
  await thread.decideApproval(click(team, row, "approve", admin));
  expect(toolCalls).toEqual([]);

  // A known read still runs, and so does the owner's and an admin's write.
  await expect(memberCall(stub, connectionId, "list_issues")).resolves.toMatchObject({ ok: true });
  for (const tool of ["create_issue", "update_issue", "send_email"]) {
    await expect(memberCall(stub, connectionId, tool, { approved: true })).resolves.toMatchObject({
      code: "read_only",
    });
  }
  // A tool an admin allowed isn't a known read.
  await expect(memberCall(stub, connectionId, "get_report")).resolves.toMatchObject({
    code: "read_only",
  });
  await expect(
    memberCall(stub, connectionId, "create_issue", { actor: admin, approved: true }),
  ).resolves.toMatchObject({ ok: true });

  // An Always allow grant doesn't turn a write into a read, or a read into a write.
  await runInDurableObject(stub, (_agent, { storage }) => {
    const store = new McpStore(storage);
    store.setToolAccess(connectionId, "create_issue", admin, "always");
    store.setToolAccess(connectionId, "list_issues", admin, "always");
  });
  await expect(
    memberCall(stub, connectionId, "create_issue", { readUntrusted: false }),
  ).resolves.toMatchObject({ code: "read_only" });
  await expect(
    memberCall(stub, connectionId, "list_issues", { approved: true }),
  ).resolves.toMatchObject({ ok: true });

  const listed = await stub.mcpCommand({
    actor: { memberId: requester },
    channelId: channel,
    threadTs,
    action: { kind: "connections" },
  });
  expect(listed.text).toContain("read only for members");
  const audit = await stub.dashboardAudit({
    workspaceId: team,
    memberId: admin,
    filter: "settings",
  });
  expect(audit?.map(({ detail }) => detail)).toContainEqual(
    expect.objectContaining({ kind: "connection", action: "read_only" }),
  );

  await setLevel(stub, connectionId, "write");
  await expect(
    memberCall(stub, connectionId, "send_email", { approved: true }),
  ).resolves.toMatchObject({ ok: true });
}, 30_000);

it("checks every call of a grouped email approval against the level", async () => {
  const team = workspaceId.parse("T_READ_ONLY_GROUP");
  const { stub, thread, row } = await askToSend(team, [
    ["send-1", mail("a@example.com")],
    ["send-2", mail("b@example.com")],
  ]);
  const id = await runInDurableObject(
    stub,
    (_agent, { storage }) => new McpStore(storage).list()[0]?.id ?? "",
  );
  await setLevel(stub, id, "read");

  await thread.decideApproval(click(team, row, "approve", requester));

  expect(toolCalls).toEqual([]);
}, 20_000);

it("runs nothing for a requester an admin has since removed", async () => {
  const team = workspaceId.parse("T_REMOVED_APPROVAL");
  const { stub, thread, row } = await askForGrant(team);
  expect(await stub.setChosenMembers({ workspaceId: team, setBy: requester, members: null })).toBe(
    false,
  );
  expect(await stub.setChosenMembers({ workspaceId: team, setBy: admin, members: [] })).toBe(true);

  await thread.decideApproval(click(team, row, "approve", admin));

  expect(toolCalls).toEqual([]);
  expect(await onlyApproval(thread)).toMatchObject({ status: "rejected", state: null });
  expect(sent("chat.postEphemeral").at(-1)?.fields.text).toContain("can no longer use Carl");
}, 20_000);

it("gives a member who wasn't chosen one private note and runs nothing", async () => {
  const team = workspaceId.parse("T_NOT_CHOSEN");
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  await stub.setChosenMembers({ workspaceId: team, setBy: admin, members: [other] });
  const model = scriptedModel([textStep("Hello."), textStep("Hello again.")]);
  const notes = () =>
    sent("chat.postMessage").filter(({ fields }) => fields.text?.includes("not on the list"));

  await ask(team, requester, "<@U_CARL> hello", model);
  await ask(team, requester, "<@U_CARL> hello?", model, undefined, "300.003");

  expect(model.doStreamCalls).toHaveLength(0);
  expect(notes()).toHaveLength(1);
  expect(notes()[0]?.fields.channel).toBe("D_APPROVER");

  // A chosen member and an unlisted admin both get an answer.
  await ask(team, other, "<@U_CARL> hello", model, undefined, "300.004");
  await ask(team, admin, "<@U_CARL> hello", model, undefined, "300.005");
  expect(model.doStreamCalls).toHaveLength(2);
}, 20_000);
