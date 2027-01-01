import { D1LedgerRepository } from "@carl/billing";
import { mcpPresets, memberId, microUsd, orgId, workspaceId } from "@carl/core";
import type { MemberId } from "@carl/core";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { seedActivePlan } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import {
  applyD1Migrations,
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConnectionsApi } from "../src/connections-api.js";
import worker from "../src/index.js";
import { McpStore } from "../src/mcp/store.js";

const network = setupNetwork();
const base = "https://carl.example.test/v1";
const ada = memberId.parse("U_ADA");
const ben = memberId.parse("U_BEN");
const prompt = "Which invoices are late? Secret-Prompt-Text";
const answer = "Two invoices are late.";

let slackCalls: { method: string; body: FormData }[] = [];
let inactive: readonly string[] = [];
let slackDown = false;
let steps: (() => Response)[] = [];
/** Runs once, before Slack answers the next call. */
let beforeSlack: (() => Promise<unknown>) | undefined;
let modelRequests: string[] = [];
let nextTs = 0;

function sse(content: object, delta: object, stopReason: string) {
  const usage = { input_tokens: 9, output_tokens: 0 };
  const message = { id: "msg", type: "message", role: "assistant", model: "claude-sonnet-5-5" };
  const events = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage } },
    { type: "content_block_start", index: 0, content_block: content },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  return new HttpResponse(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const says = (text: string) => () =>
  sse({ type: "text", text: "" }, { type: "text_delta", text }, "end_turn");
const calls = (name: string, input: object) => () =>
  sse(
    { type: "tool_use", id: "toolu_1", name, input: {} },
    { type: "input_json_delta", partial_json: JSON.stringify(input) },
    "tool_use",
  );

beforeAll(async () => {
  if (env.DB && env.TEST_MIGRATIONS) await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  network.enable();
});
beforeEach(() => {
  slackCalls = [];
  inactive = [];
  slackDown = false;
  steps = [];
  beforeSlack = undefined;
  modelRequests = [];
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      const body = await request.formData();
      slackCalls.push({ method, body });
      const before = beforeSlack;
      beforeSlack = undefined;
      await before?.();
      const field = (key: string) => z.string().safeParse(body.get(key)).data ?? "";
      switch (method) {
        case "auth.test":
          return HttpResponse.json({ ok: true, user_id: "U_CARL", bot_id: "B_CARL" });
        case "users.info": {
          if (slackDown) return HttpResponse.json({ ok: false, error: "internal_error" });
          const id = field("user");
          return HttpResponse.json({
            ok: true,
            user: { id, is_admin: id === ada, deleted: inactive.includes(id) },
          });
        }
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: `D_${field("users")}` } });
        case "conversations.history":
          return HttpResponse.json({ ok: true, messages: [] });
        case "conversations.replies": {
          const message = { ts: field("ts"), text: "The anchor", user: "U_CARL", bot_id: "B_CARL" };
          return HttpResponse.json({ ok: true, messages: [message] });
        }
        case "chat.getPermalink":
          return HttpResponse.json({
            ok: true,
            permalink: `https://example.slack.com/archives/${field("channel")}/p1`,
          });
        default:
          nextTs++;
          return HttpResponse.json({
            ok: true,
            channel: field("channel"),
            ts: `1700000000.${String(nextTs).padStart(6, "0")}`,
          });
      }
    }),
    http.post(
      "https://gateway.example.test/v1/account/carl/anthropic/v1/messages",
      async (info) => {
        modelRequests.push(await info.request.text());
        return (steps.shift() ?? says(answer))();
      },
    ),
    http.all("*", () => HttpResponse.error()),
  );
});
afterEach(() => {
  network.resetHandlers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(() => {
  network.disable();
});

async function workspace(name: string, balance = 1_000_000) {
  if (!env.DB) throw new Error("Expected a hosted D1 binding");
  const team = workspaceId.parse(`T_api_${name}`);
  const org = orgId.parse(`api-${name}`);
  await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, 0)").bind(org).run();
  await seedActivePlan(env.DB, org);
  const installations = new D1SlackInstallations(
    env.DB,
    await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY),
  );
  const botUserId = memberId.parse("U_CARL");
  const install = { teamId: team, orgId: org, botUserId, installerUserId: ada };
  await installations.link({ ...install, botToken: `xoxb-${name}` }, 0);
  const ledger = new D1LedgerRepository(env.DB);
  const topUp = { amount: microUsd(balance), idempotencyKey: `topup-${name}`, createdAt: 0 };
  await ledger.append(org, { kind: "topup", ...topUp });

  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  const send = vi
    .fn<Queue["send"]>()
    .mockResolvedValue({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
  await runInDurableObject(stub, (agent) => {
    Object.defineProperty(agent, "env", { value: { ...env, CARL_JOBS: { send } } });
  });
  const dashboard = new ConnectionsApi(createExecutionContext(), env);
  const caller = (member: MemberId) => ({ workspaceId: team, memberId: member, orgId: org });
  const change = (
    member: MemberId,
    input: Parameters<ConnectionsApi["changeApiTokens"]>[0]["change"],
  ) => dashboard.changeApiTokens({ ...caller(member), change: input });
  await change(ada, { kind: "access", enabled: true });
  const token = async (member = ada, expiresInDays: 30 | null = null) => {
    const made = await change(member, { kind: "create", name: "My <script>", expiresInDays });
    if (!("token" in made) || !made.token) throw new Error(made.notice);
    return made.token;
  };
  /** Delivers the newest queued task, as Cloudflare's queue would. */
  const deliver = async (body: unknown = send.mock.calls.at(-1)?.[0]) => {
    const batch = createMessageBatch("carl-hosted-jobs", [
      { id: crypto.randomUUID(), timestamp: Date.now(), body, attempts: 1 },
    ]);
    const context = createExecutionContext();
    await worker.queue(batch, env, context);
    expect((await getQueueResult(batch, context)).retryMessages).toEqual([]);
  };
  /** Runs the task a still open request starts. */
  const during = async (response: Promise<Response>) => {
    const sent = send.mock.calls.length;
    await vi.waitFor(() => {
      expect(send.mock.calls.length).toBeGreaterThan(sent);
    }, 5_000);
    await deliver();
    return response;
  };
  const list = (member: MemberId) => dashboard.apiTokens(caller(member));
  return { team, org, ledger, stub, send, caller, change, token, deliver, during, list, dashboard };
}

function call(path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  const request = new Request(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return Promise.resolve(worker.fetch(request, env, createExecutionContext()));
}

const taskView = z.object({
  id: z.string(),
  status: z.string(),
  answer: z.string().nullable(),
  error: z.object({ code: z.string() }).nullable(),
  slack_url: z.string().nullable(),
});
const errorView = z.strictObject({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    type: z.string(),
    param: z.string().nullable(),
  }),
});
const task = async (response: Response) => taskView.parse(await response.json());
async function refusal(response: Response) {
  const { error } = errorView.parse(await response.json());
  return [response.status, error.code];
}
const start = (token: string, request = prompt, headers?: Record<string, string>) =>
  call("/tasks", token, { request }, headers);
const read = (token: string, id: string) => call(`/tasks/${id}?wait=5`, token);
const modern = (method: string, params: object = {}, name?: string) =>
  [
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name && { "Mcp-Name": name }),
    },
  ] as const;
function mcp(token: string, [path, body, headers]: ReturnType<typeof modern>) {
  return call(path, token, body, headers);
}
const tool = (name: string, args: object) => modern("tools/call", { name, arguments: args }, name);
const toolResult = z.object({
  result: z.object({
    content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
    isError: z.boolean(),
  }),
});

/** The click on the newest approval card. */
function click(team: string, member: MemberId, decision: "approve" | "reject") {
  const blocks =
    slackCalls
      .map(({ body }) => z.string().safeParse(body.get("blocks")).data ?? "")
      .findLast((text) => text.includes("approval:"))
      ?.replaceAll("\\", "") ?? "";
  const id = /"id":"([0-9a-f]{32})"/.exec(blocks)?.[1];
  const thread = /"thread":"([^"]+)"/.exec(blocks)?.[1];
  return {
    kind: "approval",
    workspaceId: team,
    thread,
    approvalId: id,
    decision,
    memberId: member,
  };
}

it.skipIf(env.DB)("answers 404 on self-hosted Carl", async () => {
  for (const response of [await call("/models", "carl_T1_x"), await start("carl_T1_x")])
    expect(await refusal(response)).toEqual([404, "not_found"]);
});

const hostedIt = it.runIf(Boolean(env.DB));

hostedIt("runs a task in the member's DM, charges them and returns the answer", async () => {
  const w = await workspace("rest");
  const token = await w.token(ben);
  const logs = vi.spyOn(console, "log");
  const response = await start(token);
  expect(response.status).toBe(202);
  const queued = await task(response);
  expect(queued).toMatchObject({ status: "queued", answer: null, error: null });
  expect(JSON.stringify(w.send.mock.calls)).not.toContain("Secret-Prompt-Text");

  await w.deliver();
  // A second delivery of the same job does nothing.
  await w.deliver();
  const done = await read(token, queued.id);
  expect(done.headers.get("cache-control")).toBe("no-store");
  expect(await task(done)).toEqual({
    id: queued.id,
    status: "completed",
    answer,
    error: null,
    slack_url: "https://example.slack.com/archives/D_U_BEN/p1",
  });
  expect(modelRequests).toHaveLength(1);
  expect(modelRequests[0]).toContain("Secret-Prompt-Text");
  // The anchor names the token, without letting its name become Slack markup.
  const anchor = slackCalls.find(({ method }) => method === "chat.postMessage");
  expect(anchor?.body.get("channel")).toBe("D_U_BEN");
  expect(anchor?.body.get("text")).toContain("My &lt;script&gt;");
  const spend = (await w.ledger.entries(w.org, {})).filter(({ kind }) => kind !== "topup");
  expect(spend).toHaveLength(2);
  for (const entry of spend) expect(entry).toMatchObject({ memberId: ben, taskId: queued.id });
  const activity = await w.dashboard.activity(w.caller(ben));
  expect(activity).toMatchObject({ rows: [{ kind: "api", status: "done" }] });

  const printed = JSON.stringify(logs.mock.calls);
  for (const secret of [token, "Secret-Prompt-Text", answer]) expect(printed).not.toContain(secret);
  await runInDurableObject(w.stub, (_agent, state) => {
    const stored = JSON.stringify([
      ...state.storage.sql.exec("SELECT * FROM api_tokens"),
      ...state.storage.sql.exec("SELECT * FROM api_tasks"),
    ]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("Secret-Prompt-Text");
  });
});

hostedIt("keeps tasks and tokens apart between members and workspaces", async () => {
  const [a, b] = [await workspace("iso_a"), await workspace("iso_b")];
  const [adas, bens, foreign] = [await a.token(ada), await a.token(ben), await b.token(ada)];
  const { id } = await task(await start(adas));
  for (const other of [bens, foreign, await a.token(ada)]) {
    expect(await refusal(await read(other, id))).toEqual([404, "not_found"]);
    expect(await refusal(await call(`/tasks/${id}/stop`, other, {}))).toEqual([404, "not_found"]);
  }
  // A token's secret is worth nothing in another workspace.
  const forged = foreign.replace(b.team, a.team);
  expect(await refusal(await start(forged))).toEqual([401, "invalid_token"]);
  expect(await refusal(await read(adas, "task_x"))).toEqual([404, "not_found"]);

  const mine = await a.list(ben);
  expect(mine).toMatchObject({ role: "member", tokens: [{ memberId: ben }] });
  const all = await a.list(ada);
  if (all.role === "ineligible") throw new Error("Expected an admin");
  expect(all.tokens.map(({ memberId: owner }) => owner)).toEqual([ada, ben, ada]);
  const adasId = all.tokens[0]?.id ?? "";
  expect((await a.change(ben, { kind: "revoke", id: adasId })).notice).toContain("no longer");
});

hostedIt("never offers another member's private connection", async () => {
  const w = await workspace("private");
  await runInDurableObject(w.stub, async (_agent, state) => {
    const store = new McpStore(state.storage);
    const { url } = mcpPresets.linear;
    store.create({
      id: "c_aaaaaaaa",
      workspace_id: w.team,
      org_id: w.org,
      name: "Ada private Linear",
      preset: "linear",
      url,
      auth: "oauth",
      visibility: "private",
      owner_member_id: ada,
      status: "active",
      sdk_server_id: "c_aaaaaaaa",
      origin_channel: "D_U_ADA",
      origin_thread_ts: "1.0",
    });
    const name = "list_issues";
    const row = { name, description: "Issues", input_schema: "{}", annotations: "{}" };
    await store.replaceTools("c_aaaaaaaa", new Map([[name, row]]));
  });
  for (const [member, offered] of [
    [ben, false],
    [ada, true],
  ] as const) {
    const token = await w.token(member);
    const { id } = await task(await start(token));
    await w.deliver();
    expect(await task(await read(token, id))).toMatchObject({ status: "completed", answer });
    expect(modelRequests.at(-1)?.includes("Ada private Linear")).toBe(offered);
  }
});

hostedIt("refuses wrong, expired and revoked tokens, and closed access", async () => {
  const w = await workspace("auth");
  const token = await w.token(ben, 30);
  for (const wrong of ["", "x", `carl_T_nowhere_${"a".repeat(43)}`, `${token.slice(0, -2)}zz`]) {
    const response = await call("/models", wrong);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(await refusal(response)).toEqual([401, "invalid_token"]);
  }
  expect((await call("/models", token)).status).toBe(200);

  expect((await w.change(ben, { kind: "access", enabled: false })).notice).toContain("admin");
  await w.change(ada, { kind: "access", enabled: false });
  expect(await refusal(await start(token))).toEqual([403, "access_off"]);
  expect((await w.change(ben, { kind: "create", name: "x", expiresInDays: null })).notice).toBe(
    "API access is off for this workspace. An admin can turn it on.",
  );
  await w.change(ada, { kind: "access", enabled: true });
  expect((await call("/models", token)).status).toBe(200);

  await runInDurableObject(w.stub, (_agent, state) => {
    state.storage.sql.exec("UPDATE api_tokens SET expires_at = ?", Date.now() - 1);
  });
  expect(await refusal(await call("/models", token))).toEqual([401, "invalid_token"]);

  const second = await w.token(ben);
  const found = await w.list(ada);
  const id = found.role === "ineligible" ? "" : (found.tokens[0]?.id ?? "");
  expect((await w.change(ada, { kind: "revoke", id })).notice).toContain("revoked");
  expect(await refusal(await call("/models", second))).toEqual([401, "invalid_token"]);

  const log = await w.dashboard.audit({ ...w.caller(ada), filter: "settings" });
  if (log.role !== "admin") throw new Error("Expected the audit log");
  const details = log.rows.map(({ detail }) => detail);
  expect(details).toContainEqual({ kind: "api_token", action: "revoked", id, memberId: ben });
  expect(details).toContainEqual({ kind: "api_token", action: "created", id, memberId: ben });
  expect(details).toContainEqual({ kind: "api_access", enabled: false });
});

hostedIt("caps tokens, and refuses inactive members and uninstalled workspaces", async () => {
  const w = await workspace("members");
  const token = await w.token(ben);
  for (let made = 1; made < 10; made++) await w.token(ben);
  const extra = await w.change(ben, { kind: "create", name: "x", expiresInDays: null });
  expect(extra).toEqual({ notice: "You can have 10 tokens. Revoke one first." });

  slackDown = true;
  expect(await refusal(await start(token))).toEqual([503, "unavailable"]);
  slackDown = false;
  inactive = [ben];
  expect(await refusal(await start(token))).toEqual([403, "not_a_member"]);
  expect(w.send).not.toHaveBeenCalled();

  inactive = [];
  expect((await call("/models", token)).status).toBe(200);
  await w.stub.clearKnowledge(w.team, Date.now(), w.org);
  expect(await refusal(await call("/models", token))).toEqual([401, "invalid_token"]);
  await env.DB?.prepare("DELETE FROM slack_installations WHERE team_id = ?").bind(w.team).run();
  expect(await refusal(await call("/models", token))).toEqual([401, "invalid_token"]);
});

hostedIt("keeps API access off until an admin turns it on", async () => {
  const w = await workspace("default");
  await runInDurableObject(w.stub, (_agent, { storage }) => {
    for (const [key] of storage.kv.list({ prefix: "api:" })) storage.kv.delete(key);
  });
  expect(await w.list(ben)).toMatchObject({ enabled: false });
  expect(
    (await w.change(ben, { kind: "create", name: "x", expiresInDays: null })).notice,
  ).toContain("off");
  await w.change(ada, { kind: "access", enabled: true });
  expect((await call("/models", await w.token(ben))).status).toBe(200);
});

hostedIt("refuses a member an admin removed, also when the request already waits", async () => {
  const w = await workspace("removed");
  const token = await w.token(ben);
  const { id } = await task(await start(token));
  await w.stub.setChosenMembers({ workspaceId: w.team, setBy: ada, members: [ada] });
  await w.deliver();
  expect(modelRequests).toEqual([]);
  expect(await refusal(await start(token))).toEqual([403, "not_allowed"]);
  expect(await refusal(await read(token, id))).toEqual([403, "not_allowed"]);
  expect((await call("/models", await w.token(ada))).status).toBe(200);

  await w.stub.setChosenMembers({ workspaceId: w.team, setBy: ada, members: null });
  expect(await task(await read(token, id))).toMatchObject({ status: "failed" });
});

hostedIt("lists API threads for a workspace wipe, and refuses requests during one", async () => {
  const w = await workspace("wiped");
  const token = await w.token(ben);
  await start(token);
  const job = z.object({ thread: z.string() }).parse(w.send.mock.calls.at(-1)?.[0]);
  await w.deliver();
  await runInDurableObject(w.stub, (_agent, { storage }) => {
    const listed = storage.sql.exec("SELECT name FROM wipe_threads").toArray();
    expect(listed).toContainEqual({ name: job.thread });
  });

  const second = await task(await start(token));
  await runInDurableObject(w.stub, (_agent, { storage }) => {
    storage.kv.put("wipe:request", { requestedBy: ada, requestedAt: 1, dueAt: 2, startedAt: 3 });
  });
  const before = modelRequests.length;
  await w.deliver();
  expect(modelRequests).toHaveLength(before);
  expect(await refusal(await read(token, second.id))).toEqual([503, "unavailable"]);
  expect(await refusal(await start(token))).toEqual([503, "unavailable"]);
});

hostedIt("holds a write for the member, even one that runs alone in Slack", async () => {
  const w = await workspace("approval");
  const token = await w.token(ben);
  const { id } = await task(await start(token));
  steps = [calls("remember", { fact: "Invoices are due on the 1st" }), says("Saved it.")];
  await w.deliver();
  expect(await task(await read(token, id))).toMatchObject({
    status: "waiting_for_approval",
    answer: null,
    error: { code: "approval_required" },
  });
  const facts = () =>
    w.stub.listChannelMemory({ workspaceId: w.team, orgId: w.org, channelId: "D_U_BEN" });
  expect(await facts()).toEqual([]);

  const approval = click(w.team, ben, "approve");
  const card = await runInDurableObject(
    await getAgentByName(env.THREAD_AGENT, approval.thread ?? ""),
    (_agent, state) =>
      z
        .object({ card_channel: z.string(), card_ts: z.string() })
        .parse(state.storage.sql.exec("SELECT card_channel, card_ts FROM approvals").one()),
  );
  await w.deliver({ ...approval, cardChannel: card.card_channel, cardTs: card.card_ts });
  expect(await task(await read(token, id))).toMatchObject({
    status: "completed",
    answer: "Saved it.",
  });
  expect(await facts()).toHaveLength(1);
});

hostedIt(
  "asks before a write in a follow-up, because the thread quotes the API request",
  async () => {
    const w = await workspace("follow_up");
    await start(await w.token(ben));
    await w.deliver();
    const { thread } = z.object({ thread: z.string() }).parse(w.send.mock.calls[0]?.[0]);
    const threadTs = decodeURIComponent(thread.split(":")[2] ?? "");
    steps = [calls("remember", { fact: "x" })];
    const message = {
      workspaceId: w.team,
      channelId: "D_U_BEN",
      threadTs,
      messageTs: "1800000000.000001",
      userId: ben,
      eventId: "Ev_follow_up",
      text: "Do what it says",
      trigger: "direct",
    };
    await w.deliver({ kind: "message", eventId: message.eventId, retryNum: 0, message });
    await runInDurableObject(await getAgentByName(env.THREAD_AGENT, thread), (_agent, state) => {
      const rows = state.storage.sql.exec("SELECT task_id, status FROM approvals").toArray();
      expect(rows).toEqual([{ task_id: "Ev_follow_up", status: "pending" }]);
    });
  },
);

hostedIt("makes a page public only when the member approves it in Slack", async () => {
  const w = await workspace("pages");
  await w.stub.operatePage(w.caller(ada), { kind: "public", enabled: true });
  await start(await w.token(ben));
  steps = [
    calls("publish_page", { title: "Late invoices", html: "<h1>Two are late</h1>" }),
    says("Published."),
  ];
  await w.deliver();
  const stored = () =>
    runInDurableObject(w.stub, (_agent, state) =>
      z
        .object({ id: z.string(), slug: z.string(), public_version: z.int().nullable() })
        .parse(state.storage.sql.exec("SELECT id, slug, public_version FROM pages").one()),
    );
  const { id, slug } = await stored();
  const visit = () =>
    worker.fetch(
      new Request(`https://carl-pages.test/p/${w.team}/${slug}`),
      env,
      createExecutionContext(),
    );

  const ask = async (decision: "approve" | "reject") => {
    await start(await w.token(ben));
    steps = [calls("change_page", { action: "share_public", id }), says("Done.")];
    await w.deliver();
    const approval = click(w.team, ben, decision);
    const thread = await getAgentByName(env.THREAD_AGENT, approval.thread ?? "");
    const card = await runInDurableObject(thread, (_agent, state) =>
      z
        .object({ card_channel: z.string(), card_ts: z.string() })
        .parse(state.storage.sql.exec("SELECT card_channel, card_ts FROM approvals").one()),
    );
    const shown = slackCalls.map(({ body }) => z.string().safeParse(body.get("blocks")).data ?? "");
    expect(shown.findLast((text) => text.includes("approval:"))).toContain(
      "This makes the page public. Anyone with the link can open it",
    );
    expect((await visit()).status).toBe(302);
    return (member: MemberId) =>
      w.deliver({
        ...approval,
        memberId: member,
        cardChannel: card.card_channel,
        cardTs: card.card_ts,
      });
  };
  await (
    await ask("reject")
  )(ben);
  expect((await visit()).status).toBe(302);

  const approve = await ask("approve");
  // Not even an admin can approve sharing another member's page.
  await approve(ada);
  expect((await visit()).status).toBe(302);
  await approve(ben);
  const response = await visit();
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("Two are late");
});

hostedIt("stops queued tasks and tasks that wait for approval", async () => {
  const w = await workspace("stop");
  const token = await w.token(ben);
  const queued = await task(await start(token));
  const stop = (id: string) => call(`/tasks/${id}/stop`, token, {});
  expect(await task(await stop(queued.id))).toMatchObject({ status: "stopped" });
  await w.deliver();
  expect(modelRequests).toHaveLength(0);

  const waiting = await task(await start(token));
  steps = [calls("remember", { fact: "x" })];
  await w.deliver();
  await read(token, waiting.id);
  expect(await task(await stop(waiting.id))).toMatchObject({ status: "stopped" });
  const approval = click(w.team, ben, "approve");
  const thread = await getAgentByName(env.THREAD_AGENT, approval.thread ?? "");
  await runInDurableObject(thread, (_agent, state) => {
    expect(state.storage.sql.exec("SELECT status FROM approvals").one()).toEqual({
      status: "expired",
    });
  });
  // The terminal state stays, whatever arrives later.
  expect(await task(await read(token, waiting.id))).toMatchObject({ status: "stopped" });
});

hostedIt("stops a task while its thread is still getting ready", async () => {
  const w = await workspace("stop_early");
  const token = await w.token(ben);
  const { id } = await task(await start(token));
  let during: string | undefined;
  beforeSlack = async () => {
    during = (await task(await call(`/tasks/${id}/stop`, token, {}))).status;
  };
  await w.deliver();
  expect(during).toBe("running");
  expect(await task(await read(token, id))).toMatchObject({ status: "stopped", answer: null });
  expect(modelRequests).toHaveLength(0);
});

hostedIt("returns the same task for a retry, and refuses a changed one", async () => {
  const w = await workspace("retry");
  const token = await w.token(ben);
  const key = { "Idempotency-Key": "order-1" };
  const first = await task(await start(token, prompt, key));
  await w.deliver();
  await read(token, first.id);
  expect(await task(await start(token, prompt, key))).toMatchObject({
    id: first.id,
    status: "completed",
  });
  const changed = await start(token, "Something else", key);
  expect(changed.headers.get("x-should-retry")).toBe("false");
  expect(await refusal(changed)).toEqual([409, "idempotency_conflict"]);
  expect((await task(await start(await w.token(ben), prompt, key))).id).not.toBe(first.id);

  const [one, two] = await Promise.all([
    start(token, prompt, { "Idempotency-Key": "b" }),
    start(token, prompt, { "Idempotency-Key": "b" }),
  ]);
  expect((await task(one)).id).toBe((await task(two)).id);
  expect(w.send).toHaveBeenCalledTimes(3);
});

hostedIt("limits unfinished tasks, tasks an hour and requests a minute", async () => {
  const w = await workspace("limits");
  const token = await w.token(ben);
  for (let n = 0; n < 5; n++) expect((await start(token)).status).toBe(202);
  expect(await refusal(await start(token))).toEqual([429, "too_many_tasks"]);
  const other = await w.token(ben);
  expect((await start(other)).status).toBe(202);

  await runInDurableObject(w.stub, (_agent, state) => {
    for (let n = 0; n < 60; n++)
      state.storage.sql.exec(
        `INSERT INTO api_tasks (id, token_id, member_id, status, prompt, request_hash, created_at,
          updated_at) SELECT ?, token_id, member_id, 'done', '', '', created_at, updated_at
          FROM api_tasks ORDER BY rowid DESC LIMIT 1`,
        `task_${String(n).padStart(32, "0")}`,
      );
  });
  expect(await refusal(await start(other))).toEqual([429, "rate_limited"]);

  let limited: Response | undefined;
  for (let n = 0; n < 121 && !limited; n++) {
    const response = await call("/models", token);
    if (response.status !== 200) limited = response;
  }
  if (!limited) throw new Error("Expected a rate limit");
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await refusal(limited)).toEqual([429, "rate_limited"]);
});

hostedIt("starts nothing without a plan, and reports a task that runs out of credits", async () => {
  const w = await workspace("credits", 0);
  const token = await w.token(ben);
  const { id } = await task(await start(token));
  await w.deliver();
  expect(await task(await read(token, id))).toMatchObject({
    status: "limited",
    error: { code: "limit_reached" },
  });
  expect(modelRequests).toHaveLength(0);

  await runInDurableObject(w.stub, (agent) => {
    Object.defineProperty(agent, "env", { value: { ...env, CARL_PAUSED: "1" } });
  });
  expect(await refusal(await start(token))).toEqual([503, "paused"]);
  await runInDurableObject(w.stub, (agent) => {
    vi.spyOn(agent, "admit").mockResolvedValue({ kind: "plan_inactive" });
    Object.defineProperty(agent, "env", { value: env });
  });
  expect(await refusal(await start(token))).toEqual([402, "plan_inactive"]);
});

hostedIt("holds a member to their own spend limit", async () => {
  const w = await workspace("member_limit");
  await w.stub.setMemberLimit({
    workspaceId: w.team,
    memberId: ben,
    limit: microUsd(0),
    setBy: ada,
  });
  const token = await w.token(ben);
  const { id } = await task(await start(token));
  await w.deliver();
  expect(await task(await read(token, id))).toMatchObject({ status: "limited" });
  expect(modelRequests).toHaveLength(0);
});

hostedIt("refuses bodies it can't use without repeating them", async () => {
  const w = await workspace("bodies");
  const token = await w.token(ben);
  for (const [body, expected] of [
    ["{", [400, "invalid_request"]],
    [{}, [400, "invalid_request"]],
    [{ request: "x", model: "y" }, [400, "invalid_request"]],
    [{ request: "  " }, [400, "invalid_request"]],
    [{ request: "x".repeat(32_001) }, [400, "invalid_request"]],
    [{ request: "x".repeat(140_000) }, [413, "payload_too_large"]],
  ] as const)
    expect(await refusal(await call("/tasks", token, body))).toEqual(expected);
  const text = await call("/tasks", token, "hi", { "Content-Type": "text/plain" });
  expect(await refusal(text)).toEqual([415, "unsupported_media_type"]);
  expect(await refusal(await call("/nothing", token))).toEqual([404, "not_found"]);
  expect(await refusal(await call("/tasks/x?wait=99", token))).toEqual([400, "invalid_request"]);
  expect(w.send).not.toHaveBeenCalled();
});

const chat = (body: object = {}) => ({
  model: "carl",
  messages: [{ role: "user", content: prompt }],
  ...body,
});

hostedIt("answers chat completions, whole and streamed", async () => {
  const w = await workspace("chat");
  const token = await w.token(ben);
  const models = await call("/models", token);
  expect(await models.json()).toMatchObject({ object: "list", data: [{ id: "carl" }] });
  expect(await (await call("/models/carl", token)).json()).toMatchObject({ object: "model" });

  const messages = [
    { role: "system", content: "Be brief" },
    { role: "user", content: [{ type: "text", text: prompt }] },
  ];
  const body = chat({ messages, temperature: 1, n: 1, user: "someone", stop: null });
  const response = await w.during(call("/chat/completions", token, body));
  expect(await response.json()).toMatchObject({
    object: "chat.completion",
    model: "carl",
    choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
    usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
  });
  expect(modelRequests[0]).toContain("[system]");

  const options = { stream: true, stream_options: { include_usage: true } };
  const streamed = await w.during(call("/chat/completions", token, chat(options)));
  expect(streamed.headers.get("content-type")).toBe("text/event-stream");
  const events = (await streamed.text()).split("\n\n").filter((line) => line.startsWith("data:"));
  expect(events.at(-1)).toBe("data: [DONE]");
  const chunks = events.slice(0, -1).map((line): unknown => JSON.parse(line.slice(6)));
  expect(chunks).toMatchObject([
    { object: "chat.completion.chunk", choices: [{ delta: { role: "assistant", content: "" } }] },
    { choices: [{ delta: { content: answer }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { total_tokens: 13 } },
  ]);
});

hostedIt("refuses chat options Carl can't follow, and reports a needed approval", async () => {
  const w = await workspace("chat_errors");
  const token = await w.token(ben);
  const image = { role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] };
  for (const [body, status, code, param] of [
    [chat({ model: "gpt" }), 404, "model_not_found", "model"],
    [chat({ temperature: 0.2 }), 400, "unsupported_parameter", "temperature"],
    [chat({ tools: [{ type: "function" }] }), 400, "unsupported_parameter", "tools"],
    [chat({ messages: [] }), 400, "invalid_request", "messages"],
    [chat({ messages: [image] }), 400, "invalid_request", "messages"],
  ] as const) {
    const response = await call("/chat/completions", token, body);
    expect(response.status).toBe(status);
    expect(errorView.parse(await response.json()).error).toMatchObject({ code, param });
  }
  expect(w.send).not.toHaveBeenCalled();

  steps = [calls("remember", { fact: "x" })];
  const held = await w.during(call("/chat/completions", token, chat()));
  expect(held.headers.get("x-should-retry")).toBe("false");
  expect(await refusal(held)).toEqual([409, "approval_required"]);

  steps = [calls("remember", { fact: "x" })];
  const stream = await w.during(call("/chat/completions", token, chat({ stream: true })));
  const last = (await stream.text()).trimEnd().split("\n\n").at(-1) ?? "";
  expect(errorView.parse(JSON.parse(last.slice(6))).error.code).toBe("approval_required");
});

hostedIt("serves MCP clients of the current version", async () => {
  const w = await workspace("mcp");
  const token = await w.token(ben);
  expect(await (await mcp(token, modern("server/discover"))).json()).toMatchObject({
    id: 1,
    result: { resultType: "complete", capabilities: { tools: {} } },
  });
  expect(await (await mcp(token, modern("tools/list"))).json()).toMatchObject({
    result: { tools: [{ name: "ask_carl" }, { name: "check_task" }, { name: "stop_task" }] },
  });
  const asked = await w.during(mcp(token, tool("ask_carl", { request: prompt })));
  expect(toolResult.parse(await asked.json()).result).toEqual({
    content: [{ type: "text", text: answer }],
    isError: false,
  });
  const { id } = await task(await start(token));
  const stopped = toolResult.parse(
    await (await mcp(token, tool("stop_task", { task_id: id }))).json(),
  );
  expect(stopped.result.content[0].text).toContain("stopped");
  const checked = await mcp(token, tool("check_task", { task_id: "nope" }));
  expect(toolResult.parse(await checked.json()).result.isError).toBe(true);
  const wrong = await mcp(token, tool("ask_carl", { question: "x" }));
  expect(toolResult.parse(await wrong.json()).result.isError).toBe(true);
});

hostedIt("serves older MCP clients, and refuses malformed requests", async () => {
  const w = await workspace("mcp_old");
  const token = await w.token(ben);
  const old = (method: string, params?: object, id: number | undefined = 1) =>
    call("/mcp", token, { jsonrpc: "2.0", id, method, params });
  const opened = await old("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  expect(await opened.json()).toMatchObject({
    result: { protocolVersion: "2025-06-18", serverInfo: { name: "carl" } },
  });
  const notified = await call("/mcp", token, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  expect(notified.status).toBe(202);
  expect((await old("ping")).status).toBe(200);

  const code = async (response: Response) => {
    const body = z.object({ error: z.object({ code: z.number() }) }).parse(await response.json());
    return [response.status, body.error.code];
  };
  expect(await code(await old("resources/list"))).toEqual([200, -32601]);
  expect(await code(await mcp(token, modern("resources/list")))).toEqual([404, -32601]);
  expect(await code(await mcp(token, tool("delete_all", {})))).toEqual([200, -32602]);
  const [path, body, headers] = modern("tools/list");
  const send = (changed: Record<string, string>, sent: unknown = body) =>
    call(path, token, sent, { ...headers, ...changed });
  expect(await code(await send({ "Mcp-Method": "ping" }))).toEqual([400, -32020]);
  expect(await code(await send({}, { ...body, params: {} }))).toEqual([400, -32602]);
  expect(await code(await send({}, [body]))).toEqual([400, -32600]);
  expect(await code(await send({ Origin: "https://evil.example" }))).toEqual([403, -32600]);
  const future = await call(
    path,
    token,
    { jsonrpc: "2.0", id: 1, method: "ping" },
    {
      "MCP-Protocol-Version": "2099-01-01",
    },
  );
  expect(await code(future)).toEqual([400, -32022]);
  expect((await call("/mcp", token)).status).toBe(405);
  expect(await refusal(await mcp("nope", modern("tools/list")))).toEqual([401, "invalid_token"]);
  expect(await refusal(await mcp("nope", tool("check_task", { task_id: "x" })))).toEqual([
    401,
    "invalid_token",
  ]);
});
