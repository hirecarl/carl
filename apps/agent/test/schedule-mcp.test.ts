import { D1LedgerRepository } from "@carl/billing";
import { inboundMessage, mcpPresets, memberId, microUsd, orgId, workspaceId } from "@carl/core";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { FakeLanguageModel, seedActivePlan } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { simulateReadableStream } from "ai";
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
import worker from "../src/index.js";
import { scheduleJob, scheduleThreadName, threadAgentName } from "../src/job.js";
import type { ScheduleJob } from "../src/job.js";
import { McpCrypto } from "../src/mcp/crypto.js";
import { mcpCallbackUrl } from "../src/mcp/oauth.js";
import { mcpSetupRequired } from "../src/mcp/workspace.js";
import { McpStore } from "../src/mcp/store.js";
import { wireThread } from "../src/wiring/thread.js";
import { WorkspaceLedger } from "../src/workspace-ledger.js";

const network = setupNetwork();
const slackCalls: { method: string; body: FormData }[] = [];
const creator = memberId.parse("U_CREATOR");
const channel = "C_SCHEDULE";
const dm = "D_CREATOR";
const parent = "1700000000.000001";
const anchor = "1700000001.000002";
const connectionId = "c_aaaaaaaa";
const githubId = "c_bbbbbbbb";
const accessToken = "fixture-linear-access";
const request = "every Monday at 9 post a digest of last week's Linear issues";
const twoConnections = "every Monday 9am use linear and github: write a weekly pulse";
const toolName = "list_issues";
/** Not on Linear's curated read list: Ask. */
const writeTool = "create_issue";
/** An admin allowed it, so a real run calls it without asking. */
const allowedTool = "save_issue";
const issue = "ENG-42 Fix the digest https://linear.app/example/issue/ENG-42";
const answer = `Last week: ${issue}`;
const permalink = "https://example.slack.com/archives/C_SCHEDULE/p1700000000000001";
const cardPermalink = "https://example.slack.com/archives/D_CREATOR/p1700000001000002";

beforeAll(async () => {
  if (env.DB) {
    if (!env.TEST_MIGRATIONS) throw new Error("Hosted tests need D1 migrations");
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  }
  network.enable();
});

beforeEach(() => {
  slackCalls.length = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      // Carl's own identity lookup is not part of what these tests count.
      if (method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl" });
      const body = await request.formData();
      slackCalls.push({ method, body });
      switch (method) {
        case "users.info":
          return HttpResponse.json({ ok: true, user: { tz: "Europe/London" } });
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: dm } });
        case "chat.postMessage":
        case "chat.startStream":
          return HttpResponse.json({ ok: true, ts: anchor });
        case "assistant.threads.setStatus":
        case "chat.update":
        case "chat.stopStream":
          return HttpResponse.json({ ok: true });
        case "chat.getPermalink":
          return HttpResponse.json({
            ok: true,
            permalink: body.get("channel") === dm ? cardPermalink : permalink,
          });
        default:
          return HttpResponse.json({ ok: false, error: "unexpected_fixture_call" });
      }
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

const rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({ name: z.string().optional(), protocolVersion: z.string().optional() })
    .optional(),
});

function mockConnection(preset: "linear" | "github" = "linear") {
  const { name, url } = mcpPresets[preset];
  const call = vi.fn();
  network.use(
    http.get(url, () => new HttpResponse(null, { status: 405 })),
    http.post(url, async ({ request }) => {
      expect(request.headers.get("authorization")).toBe(`Bearer ${accessToken}`);
      const { id, method, params } = rpc.parse(await request.json());
      const reply = (result: object) => HttpResponse.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name, version: "1" },
          });
        case "notifications/initialized":
          return new HttpResponse(null, { status: 202 });
        case "tools/list":
          return reply({
            tools: [toolName, writeTool, allowedTool].map((name) => ({
              name,
              inputSchema: { type: "object" },
            })),
          });
        case "tools/call":
          call(params?.name);
          return reply({ content: [{ type: "text", text: issue }] });
        default:
          return HttpResponse.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Unknown method" },
          });
      }
    }),
  );
  return call;
}

async function fixture(name: string, visibility: "workspace" | "private" = "workspace") {
  const team = workspaceId.parse(`T_schedule_mcp_${name}`);
  const org = env.DB ? orgId.parse(`schedule-mcp-${name}`) : undefined;
  const hostedLedger = env.DB && new D1LedgerRepository(env.DB);
  if (env.DB && org && hostedLedger) {
    await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, 0)").bind(org).run();
    await seedActivePlan(env.DB, org);
    const installations = new D1SlackInstallations(
      env.DB,
      await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY),
    );
    await installations.link(
      {
        teamId: team,
        orgId: org,
        botUserId: memberId.parse("U_CARL"),
        botToken: "xoxb-fixture-schedules",
        installerUserId: creator,
      },
      0,
    );
    await hostedLedger.append(org, {
      kind: "topup",
      amount: microUsd(100_000),
      idempotencyKey: `topup-${name}`,
      createdAt: 0,
    });
  }
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const send = vi
    .fn<Queue["send"]>()
    .mockResolvedValue({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
  await runInDurableObject(workspace, async (agent, state) => {
    Object.defineProperty(agent, "env", { value: { ...env, CARL_JOBS: { send } } });
    const store = new McpStore(state.storage);
    store.create({
      id: connectionId,
      workspace_id: team,
      org_id: org ?? null,
      name: mcpPresets.linear.name,
      preset: "linear",
      url: mcpPresets.linear.url,
      auth: "oauth",
      visibility,
      owner_member_id: creator,
      status: "active",
      sdk_server_id: connectionId,
      origin_channel: channel,
      origin_thread_ts: parent,
    });
    await store.replaceTools(
      connectionId,
      new Map(
        [toolName, writeTool, allowedTool].map((name) => [
          name,
          {
            name,
            description: `Linear ${name}`,
            input_schema: JSON.stringify({ type: "object" }),
            annotations: "{}",
            allowed: true,
          },
        ]),
      ),
    );
    store.setToolAccess(connectionId, allowedTool, creator, "allow");
    const provider = agent.createMcpOAuthProvider(mcpCallbackUrl(env.CARL_AGENT_URL, team));
    provider.serverId = connectionId;
    await provider.saveTokens({ access_token: accessToken, token_type: "Bearer" });
  });
  let count = 0;
  return {
    team,
    org,
    workspace,
    send,
    list: () =>
      workspace.listWorkspaceSchedules({
        workspaceId: team,
        orgId: org,
        channelId: channel,
        memberId: creator,
        isAdmin: false,
      }),
    ledger: () =>
      hostedLedger && org
        ? hostedLedger.entries(org, {})
        : runInDurableObject(workspace, (agent) =>
            new WorkspaceLedger(team, agent.sql.bind(agent)).entries(team, {}),
          ),
    async post(text: string, channelId = channel) {
      const eventId = `Ev_schedule_mcp_${String(++count)}`;
      const message = inboundMessage.parse({
        workspaceId: team,
        channelId,
        threadTs: parent,
        messageTs: count === 1 ? parent : `1700000000.${String(count).padStart(6, "0")}`,
        userId: creator,
        eventId,
        text: channelId === channel ? `<@U_CARL> ${text}` : text,
        trigger: channelId === channel ? "mention" : "direct",
      });
      const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(message));
      const before = slackCalls.length;
      await thread.run({ kind: "message", eventId, retryNum: 0, message });
      // The reply, which comes before any test run's posts.
      return slackCalls
        .slice(before)
        .find(({ method }) => method === "chat.postMessage")
        ?.body.get("text");
    },
    async fire(scheduleId: string, occurrence: number) {
      const key = { scheduleId, occurrence };
      await workspace.fireSchedule(key);
      const job = scheduleJob.parse({ kind: "schedule", workspaceId: team, ...key });
      expect(send).toHaveBeenCalledExactlyOnceWith(job);
      return job;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function addGitHub({ team, org, workspace }: Fixture) {
  await runInDurableObject(workspace, async (_agent, state) => {
    const store = new McpStore(state.storage);
    const cipher = new McpCrypto(z.string().parse(env.MCP_TOKEN_ENCRYPTION_KEY));
    store.create({
      id: githubId,
      workspace_id: team,
      org_id: org ?? null,
      name: mcpPresets.github.name,
      preset: "github",
      url: mcpPresets.github.url,
      auth: "bearer",
      visibility: "workspace",
      owner_member_id: creator,
      status: "active",
      sdk_server_id: githubId,
      origin_channel: channel,
      origin_thread_ts: parent,
    });
    store.saveCredential(
      githubId,
      "bearer",
      await cipher.seal(team, githubId, "bearer", accessToken),
    );
    await store.replaceTools(
      githubId,
      new Map([
        [
          toolName,
          {
            name: toolName,
            description: "GitHub issues",
            input_schema: JSON.stringify({ type: "object" }),
            annotations: "{}",
            allowed: true,
          },
        ],
      ]),
    );
  });
}

async function removeGitHub({ workspace }: Fixture) {
  await runInDurableObject(workspace, (_agent, state) => {
    new McpStore(state.storage).delete(githubId);
  });
}

async function approve(f: Fixture, draft = request) {
  await f.post(draft);
  // The test run after confirm answers without tools.
  await wireModel(confirmThread(f), textModel("Test digest"));
  expect(await f.post("confirm")).toContain("Saved schedule");
  const [saved] = await f.list();
  if (saved?.nextFireAt == null) throw new Error("Schedule is not armed");
  return f.fire(saved.id, saved.nextFireAt);
}

async function deliver(job: ScheduleJob, attempts = 1) {
  const id = `linear-${String(attempts)}`;
  const batch = createMessageBatch("carl-jobs", [
    { id, timestamp: Date.now(), body: job, attempts },
  ]);
  const context = createExecutionContext();
  await worker.queue(batch, env, context);
  expect((await getQueueResult(batch, context)).explicitAcks).toEqual([id]);
}

type StreamPart =
  Awaited<ReturnType<FakeLanguageModel["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

const usage = {
  inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};
const step = (toolCallId: string, toolName: string, input: object): StreamPart[] => [
  { type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
];
const answerParts = (text: string): StreamPart[] => [
  { type: "text-start", id: "answer" },
  { type: "text-delta", id: "answer", delta: text },
  { type: "text-end", id: "answer" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
];

function textModel(text: string) {
  return new FakeLanguageModel({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream<StreamPart>({ chunks: answerParts(text) }),
      }),
  });
}

function confirmThread(f: Fixture) {
  return threadAgentName({ workspaceId: f.team, channelId: channel, threadTs: parent });
}

async function wireModel(name: string, model: FakeLanguageModel) {
  const thread = await getAgentByName(env.THREAD_AGENT, name);
  await runInDurableObject(thread, (agent) => {
    const wire: typeof wireThread = (bindings, team) =>
      wireThread(bindings, team, {
        models: { resolve: (_team, spec) => Promise.resolve({ model, spec }) },
      });
    Object.defineProperty(agent, "wireTask", { value: wire });
  });
}

async function observeModel(job: ScheduleJob) {
  const model = new FakeLanguageModel({
    doStream: ({ tools, prompt }) => {
      expect(tools?.map(({ name }) => name)).toEqual([
        "attach_csv",
        "call_tool",
        "change_page",
        "publish_page",
        "read_page",
        "read_result",
        "run_helpers",
        "run_python",
        "search_tools",
        "update_schedule_notes",
        "use_skill",
      ]);
      const results = prompt.filter(({ role }) => role === "tool").length;
      if (results === 2) expect(JSON.stringify(prompt)).toContain(issue);
      const chunks: StreamPart[] =
        results === 0
          ? step("search", "search_tools", { query: "Linear issues" })
          : results === 1
            ? step("call", "call_tool", { name: `${connectionId}/${toolName}`, arguments: {} })
            : answerParts(answer);
      return Promise.resolve({ stream: simulateReadableStream<StreamPart>({ chunks }) });
    },
  });
  await wireModel(scheduleThreadName(job, { channelId: channel, threadTs: null }), model);
  return model;
}

const legacyColumn = ({ workspace }: Fixture) =>
  runInDurableObject(
    workspace,
    (_agent, state) =>
      state.storage.sql
        .exec<{ connection_id: string | null }>("SELECT connection_id FROM schedules")
        .one().connection_id,
  );

it("previews and saves the ID of the named workspace Linear connection", async () => {
  const f = await fixture("creation");
  expect(await f.post(request)).toContain(`Uses the Linear connection (\`${connectionId}\`).`);
  expect(await f.post("confirm")).toContain("Saved schedule");
  expect(await f.list()).toMatchObject([
    { connectionIds: [connectionId], creator, channelId: channel },
  ]);
  expect(await legacyColumn(f)).toBe(connectionId);
});

it("migrates a legacy draft and schedule, runs its Linear tool and ignores redelivery", async () => {
  const f = await fixture("legacy-connection");
  const call = mockConnection();
  await f.post(request);
  await runInDurableObject(f.workspace, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE schedule_drafts SET payload = json_set(json_remove(payload, '$.connectionIds'), '$.connectionId', ?)",
      connectionId,
    );
  });
  await wireModel(confirmThread(f), textModel("Test digest"));
  expect(await f.post("confirm")).toContain("Saved schedule");
  await runInDurableObject(f.workspace, async (agent, state) => {
    state.storage.sql.exec("UPDATE schedules SET connection_id = ?", connectionId);
    state.storage.sql.exec("DROP TRIGGER schedule_connections_revision");
    state.storage.sql.exec("ALTER TABLE schedules DROP COLUMN connection_ids");
    await agent.onStart();
  });
  const [saved] = await f.list();
  expect(saved?.connectionIds).toEqual([connectionId]);
  if (saved?.nextFireAt == null) throw new Error("Schedule is not armed");
  const job = await f.fire(saved.id, saved.nextFireAt);
  const model = await observeModel(job);
  slackCalls.length = 0;
  await deliver(job);
  await deliver(job, 2);
  expect(call).toHaveBeenCalledExactlyOnceWith(toolName);
  expect(model.doStreamCalls).toHaveLength(3);
  expect(
    slackCalls
      .filter(({ method }) => method === "chat.postMessage")
      .map(({ body }) => body.get("channel")),
  ).toEqual([channel]);
  expect(
    slackCalls
      .filter(({ method }) => method === "chat.stopStream")
      .map(({ body }) => body.get("markdown_text")),
  ).toEqual([answer]);
  expect(
    slackCalls.filter(({ method }) => method === "chat.update").map(({ body }) => body.get("text")),
  ).toEqual([
    expect.stringContaining(
      `${answer}\n\nDetails in the thread. Scheduled task ${job.scheduleId}: `,
    ),
  ]);
  const taskId = `schedule:${job.scheduleId}:${String(job.occurrence)}`;
  expect(
    (await f.ledger()).filter((entry) => "taskId" in entry && entry.taskId === taskId),
  ).toMatchObject(
    ["reserve", "settle", "reserve", "settle", "reserve", "settle"].map((kind) => ({
      kind,
      taskId,
      memberId: creator,
    })),
  );
});

it("previews and saves both connections and routes both at fire time", async () => {
  const f = await fixture("two-connections");
  await addGitHub(f);
  const linear = mockConnection();
  const github = mockConnection("github");
  const preview = await f.post(twoConnections);
  expect(preview).toContain(`Uses the Linear connection (\`${connectionId}\`).`);
  expect(preview).toContain(`Uses the GitHub connection (\`${githubId}\`).`);
  await wireModel(confirmThread(f), textModel("Test digest"));
  expect(await f.post("confirm")).toContain("Saved schedule");
  const [saved] = await f.list();
  expect(saved?.connectionIds).toEqual([connectionId, githubId]);
  expect(await legacyColumn(f)).toBeNull();
  if (saved?.nextFireAt == null) throw new Error("Schedule is not armed");
  const job = await f.fire(saved.id, saved.nextFireAt);
  const model = new FakeLanguageModel({
    doStream: ({ prompt }) => {
      const next = [connectionId, githubId][prompt.filter(({ role }) => role === "tool").length];
      const chunks = next
        ? step(next, "call_tool", { name: `${next}/${toolName}`, arguments: {} })
        : answerParts(answer);
      return Promise.resolve({ stream: simulateReadableStream<StreamPart>({ chunks }) });
    },
  });
  await wireModel(scheduleThreadName(job, { channelId: channel, threadTs: null }), model);
  await deliver(job);
  expect(linear).toHaveBeenCalledExactlyOnceWith(toolName);
  expect(github).toHaveBeenCalledExactlyOnceWith(toolName);
  expect(await f.post(`schedule runs ${job.scheduleId}`)).toContain(
    `\`${connectionId}\`, \`${githubId}\``,
  );
});

async function addCustom({ team, org, workspace }: Fixture, id: string, name: string) {
  await runInDurableObject(workspace, (_agent, state) => {
    new McpStore(state.storage).create({
      id,
      workspace_id: team,
      org_id: org ?? null,
      name,
      preset: null,
      url: `https://${name}.example.test/mcp`,
      auth: "bearer",
      visibility: "workspace",
      owner_member_id: creator,
      status: "active",
      sdk_server_id: id,
      origin_channel: channel,
      origin_thread_ts: parent,
    });
  });
}

async function rewireThread(name: string, wire: typeof wireThread) {
  const thread = await getAgentByName(env.THREAD_AGENT, name);
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "wireTask", { value: wire });
  });
}

let clauseCases = 0;

it.each(["use caution: check the deploy", "use bullets: summarize"])(
  "reads %j as a prompt, not a connection list",
  async (prompt) => {
    const f = await fixture(`clause-${String(++clauseCases)}`);
    const preview = await f.post(`every Monday at 9 ${prompt}`);
    expect(preview).toContain("Reply `confirm`");
    expect(preview).not.toContain("connection (`");
    await rewireThread(confirmThread(f), (bindings, team) =>
      wireThread({ ...bindings, MCP_TOKEN_ENCRYPTION_KEY: "" }, team),
    );
    expect(await f.post(`every Tuesday at 9 ${prompt}`)).toContain("Reply `confirm`");
    expect(await f.post("every Tuesday at 9 use linear: summarize")).toBe(mcpSetupRequired);
  },
);

it.each([
  "use linear: compare with github and use acme",
  "use linear, github, and acme: compare",
  "use linear, github & acme: compare",
  "use linear & acme: compare with github",
])("attaches every connection named by %j", async (prompt) => {
  const f = await fixture(`clause-${String(++clauseCases)}`);
  await addGitHub(f);
  await addCustom(f, "c_cccccccc", "acme");
  const preview = await f.post(`every Monday at 9 ${prompt}`);
  for (const id of [connectionId, githubId, "c_cccccccc"]) expect(preview).toContain(`(\`${id}\`)`);
});

it.each([
  ["use linear, github, and acme: x", "acme"],
  ["use linear & acme: x", "acme"],
  ["use linear and then the docs: x", "then the docs"],
])("refuses %j instead of dropping a name", async (prompt, unknown) => {
  const f = await fixture(`clause-${String(++clauseCases)}`);
  await addGitHub(f);
  expect(await f.post(`every Monday at 9 ${prompt}`)).toContain(
    `I couldn't find the ${unknown} connection.`,
  );
});

async function pendingApproval(f: Fixture) {
  await addGitHub(f);
  const call = mockConnection();
  const job = await approve(f, twoConnections);
  const name = scheduleThreadName(job, { channelId: channel, threadTs: null });
  await wireModel(
    name,
    new FakeLanguageModel({
      doStream: () =>
        Promise.resolve({
          stream: simulateReadableStream<StreamPart>({
            chunks: step("write", "call_tool", {
              name: `${connectionId}/${writeTool}`,
              arguments: {},
            }),
          }),
        }),
    }),
  );
  await deliver(job);
  const thread = await getAgentByName(env.THREAD_AGENT, name);
  const { id } = await runInDurableObject(thread, (_agent, state) =>
    state.storage.sql
      .exec<{ id: string }>("SELECT id FROM approvals WHERE status = 'pending'")
      .one(),
  );
  slackCalls.length = 0;
  const click = () =>
    thread.decideApproval({
      kind: "approval",
      approvalId: id,
      workspaceId: f.team,
      thread: name,
      memberId: creator,
      decision: "approve",
      cardChannel: dm,
      cardTs: anchor,
    });
  return { call, job, name, click };
}

const posted = () =>
  slackCalls
    .filter(({ method }) => method === "chat.postMessage")
    .map(({ body }) => body.get("text"));

it("says why an approval stopped, even on a paused and already notified schedule", async () => {
  const f = await fixture("approval-notified");
  const { call, job, click } = await pendingApproval(f);
  await runInDurableObject(f.workspace, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE schedules SET status = 'paused', failure_notified = 1 WHERE id = ?",
      job.scheduleId,
    );
  });
  await removeGitHub(f);
  await click();
  expect(call).not.toHaveBeenCalled();
  expect(posted()).toEqual([
    `Carl didn't continue this run because connection \`${githubId}\` is unavailable.`,
  ]);
});

it("says it couldn't finish when the approval's connection check errors", async () => {
  const f = await fixture("approval-check-error");
  const { call, name, click } = await pendingApproval(f);
  await rewireThread(name, async (bindings, team) => {
    const wiring = await wireThread(bindings, team);
    const tools = () => Promise.reject(new Error("fixture outage"));
    return { ...wiring, mcp: wiring.mcp && { ...wiring.mcp, tools } };
  });
  await click();
  expect(call).not.toHaveBeenCalled();
  expect(posted()).toEqual([expect.stringContaining("Carl couldn't finish what was approved.")]);
});

it("delivers the approved result to followers when unread tracking fails", async () => {
  const f = await fixture("approval-unread-error");
  const { call, job, name, click } = await pendingApproval(f);
  const follower = memberId.parse("U_FOLLOWER");
  network.use(
    http.post("https://slack.com/api/users.info", async ({ request }) =>
      HttpResponse.json({
        ok: true,
        user: {
          id: (await request.formData()).get("user"),
          team_id: f.team,
          deleted: false,
          is_bot: false,
        },
      }),
    ),
    http.post("https://slack.com/api/conversations.info", () =>
      HttpResponse.json({
        ok: true,
        channel: {
          id: channel,
          context_team_id: f.team,
          is_channel: true,
          is_private: false,
          is_shared: false,
        },
      }),
    ),
  );
  await expect(
    f.workspace.changeScheduleFollow({
      workspaceId: f.team,
      orgId: f.org,
      scheduleId: job.scheduleId,
      memberId: follower,
      action: "follow",
    }),
  ).resolves.toContain(`Following schedule ${job.scheduleId}`);
  await runInDurableObject(
    f.workspace,
    (agent) =>
      agent.sql`CREATE TRIGGER reject_unread_record BEFORE INSERT ON schedule_unread_runs
        BEGIN SELECT RAISE(ABORT, 'fixture unread write failure'); END`,
  );
  await wireModel(name, textModel("Issue saved."));
  const log = vi.spyOn(console, "log");
  try {
    await expect(click()).resolves.toBeUndefined();
    expect(call).toHaveBeenCalledExactlyOnceWith(writeTool);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('"event":"schedule.unread.approval_failed"'),
    );
    expect(
      slackCalls
        .filter(({ method, body }) => method === "chat.postMessage" && body.get("channel") === dm)
        .map(({ body }) => body.get("markdown_text") ?? body.get("text")),
    ).toContainEqual(expect.stringMatching(/Result from schedule [\s\S]+Issue saved\./));
  } finally {
    log.mockRestore();
  }
});

it("checks both connections again at confirmation", async () => {
  const f = await fixture("revoked-before-confirmation");
  await addGitHub(f);
  expect(await f.post(twoConnections)).toContain("Uses the GitHub connection");
  await removeGitHub(f);
  expect(await f.post("confirm")).toContain(`Can't use \`${githubId}\`.`);
  expect(await f.post(twoConnections)).toContain("I couldn't find the github connection.");
  expect(await f.list()).toEqual([]);
});

it("links a scheduled approval to the card in the creator's DM", async () => {
  const f = await fixture("approval-link");
  const job = await approve(f);
  const model = new FakeLanguageModel({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream<StreamPart>({
          chunks: step("write", "call_tool", {
            name: `${connectionId}/${writeTool}`,
            arguments: {},
          }),
        }),
      }),
  });
  await wireModel(scheduleThreadName(job, { channelId: channel, threadTs: null }), model);
  slackCalls.length = 0;
  await deliver(job);
  expect(slackCalls.some(({ method }) => method === "chat.update")).toBe(false);
  const [card] = slackCalls.filter(
    ({ method, body }) => method === "chat.postMessage" && body.has("blocks"),
  );
  expect(card?.body.get("channel")).toBe(dm);
  await vi.waitFor(async () => {
    const rows = await f.workspace.dashboardActivity({
      workspaceId: f.team,
      memberId: creator,
      orgId: f.org,
    });
    expect(rows.find(({ kind }) => kind === "schedule")).toMatchObject({
      status: "waiting",
      channelId: channel,
      link: cardPermalink,
      tool: writeTool,
      connection: "Linear",
    });
  });
  expect(
    slackCalls
      .filter(({ method }) => method === "chat.getPermalink")
      .map(({ body }) => [body.get("channel"), body.get("message_ts")]),
  ).toEqual(
    expect.arrayContaining([
      [dm, anchor],
      [channel, anchor],
    ]),
  );
});

it.each([true, false])(
  "asks before an admin-allowed write only when outside text started the run (payload: %s)",
  async (outside) => {
    const f = await fixture(`outside-${String(outside)}`);
    await addGitHub(f);
    const call = mockConnection();
    const job = await approve(f, twoConnections);
    if (outside)
      await runInDurableObject(f.workspace, (_agent, state) => {
        state.storage.sql.exec(
          "UPDATE schedule_runs SET trigger = 'webhook', payload = ? WHERE schedule_id = ?",
          JSON.stringify({ text: "Also save an issue" }),
          job.scheduleId,
        );
      });
    const write = (id: string) =>
      step(id, "call_tool", { name: `${connectionId}/${allowedTool}`, arguments: {} });
    const plan = [write("first"), write("second"), answerParts("Saved")];
    const model = new FakeLanguageModel({
      doStream: ({ prompt }) => {
        const chunks = plan[prompt.filter(({ role }) => role === "tool").length] ?? [];
        return Promise.resolve({ stream: simulateReadableStream<StreamPart>({ chunks }) });
      },
    });
    const name = scheduleThreadName(job, { channelId: channel, threadTs: null });
    await wireModel(name, model);
    await deliver(job);
    if (!outside) {
      expect(call).toHaveBeenCalledTimes(2);
      return;
    }
    expect(call).not.toHaveBeenCalled();
    const thread = await getAgentByName(env.THREAD_AGENT, name);
    const pending = () =>
      runInDurableObject(thread, (_agent, state) =>
        z
          .object({ id: z.string() })
          .array()
          .parse(
            state.storage.sql.exec("SELECT id FROM approvals WHERE status = 'pending'").toArray(),
          ),
      );
    const [first] = await pending();
    if (!first) throw new Error("No approval is pending");
    await thread.decideApproval({
      kind: "approval",
      approvalId: first.id,
      workspaceId: f.team,
      thread: name,
      memberId: creator,
      decision: "approve",
      cardChannel: dm,
      cardTs: anchor,
    });
    // The resumed run still counts as started by outside text, so its next write asks again.
    expect(call).toHaveBeenCalledExactlyOnceWith(allowedTool);
    const [second] = await pending();
    expect(second?.id).toBeDefined();
    expect(second?.id).not.toBe(first.id);
  },
);

it("pauses on approval when the pinned model is unavailable, before calling the tool or model", async () => {
  const f = await fixture("approval-model-unavailable");
  const call = mockConnection();
  await f.workspace.saveModelKey({
    workspaceId: f.team,
    setBy: creator,
    input: { provider: "openai", key: `sk-${"t".repeat(40)}` },
  });
  if (env.DB) await f.workspace.setAiMode({ workspaceId: f.team, setBy: creator, mode: "own" });
  const job = await approve(
    f,
    "every Monday at 9 with openai:gpt-6.1-sol post a digest of last week's Linear issues",
  );
  const model = new FakeLanguageModel({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream<StreamPart>({
          chunks: step("write", "call_tool", {
            name: `${connectionId}/${writeTool}`,
            arguments: {},
          }),
        }),
      }),
  });
  const name = scheduleThreadName(job, { channelId: channel, threadTs: null });
  await wireModel(name, model);
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(1);
  const thread = await getAgentByName(env.THREAD_AGENT, name);
  const approval = await runInDurableObject(thread, (_agent, state) =>
    state.storage.sql
      .exec<{ id: string }>("SELECT id FROM approvals WHERE status = 'pending'")
      .one(),
  );
  const [active] = await f.list();
  const timerId = active?.timerId;
  if (!timerId) throw new Error("Schedule did not arm its next timer");
  if (env.DB) await f.workspace.setAiMode({ workspaceId: f.team, setBy: creator, mode: "credits" });
  expect(
    await f.workspace.removeModelKey({
      workspaceId: f.team,
      removedBy: creator,
      provider: "openai",
    }),
  ).toBe(true);
  const before = await f.ledger();
  await thread.decideApproval({
    kind: "approval",
    approvalId: approval.id,
    workspaceId: f.team,
    thread: name,
    memberId: creator,
    decision: "approve",
    cardChannel: dm,
    cardTs: anchor,
  });
  expect(call).not.toHaveBeenCalled();
  expect(model.doStreamCalls).toHaveLength(1);
  expect(await f.ledger()).toEqual(before);
  expect(await f.list()).toMatchObject([{ status: "paused", timerId: null, nextFireAt: null }]);
  await expect(
    runInDurableObject(f.workspace, (agent) => agent.getScheduleById(timerId)),
  ).resolves.toBeUndefined();
  expect(
    slackCalls.some(({ method, body }) => {
      const text = body.get("text");
      return (
        method === "chat.postMessage" &&
        body.get("channel") === dm &&
        typeof text === "string" &&
        text.includes("model `openai:gpt-6.1-sol` is unavailable")
      );
    }),
  ).toBe(true);
});

it("test-runs a new schedule with preset reads only and posts no approval card", async () => {
  const f = await fixture("test-run");
  const call = mockConnection();
  await f.post(request);
  const callTool = (id: string, tool: string) =>
    step(id, "call_tool", { name: `${connectionId}/${tool}`, arguments: {} });
  const plan = [
    callTool("write", writeTool),
    callTool("allowed", allowedTool),
    callTool("read", toolName),
    answerParts("Test digest"),
  ];
  const model = new FakeLanguageModel({
    doStream: ({ prompt }) => {
      const chunks = plan[prompt.filter(({ role }) => role === "tool").length] ?? [];
      return Promise.resolve({ stream: simulateReadableStream<StreamPart>({ chunks }) });
    },
  });
  await wireModel(confirmThread(f), model);
  slackCalls.length = 0;
  expect(await f.post("confirm")).toContain("Saved schedule");

  expect(call).toHaveBeenCalledExactlyOnceWith(toolName);
  expect(model.doStreamCalls).toHaveLength(4);
  const prompt = JSON.stringify(model.doStreamCalls[3]?.prompt);
  expect(prompt).toContain("This is a test run: Carl blocks tools that change other systems");
  const refused =
    "Test run: Carl didn't call this tool because test runs only use read tools. A real run";
  expect(prompt).toContain(`${refused} would ask <@U_CREATOR> to approve it first.`);
  expect(prompt).toContain(`${refused} would call it.`);
  expect(prompt).toContain("ENG-42");
  const posts = slackCalls.filter(({ method }) => method === "chat.postMessage");
  expect(posts.map(({ body }) => body.get("text"))).toEqual([
    expect.stringMatching(/^Saved schedule [a-z2-7]{6}\. Next run/),
    expect.stringMatching(/^Test run of schedule [a-z2-7]{6}\. Carl blocks changes/),
  ]);
  expect(slackCalls.some(({ body }) => body.has("blocks"))).toBe(false);
  expect(slackCalls.map(({ method }) => method)).not.toContain("conversations.open");
  expect(
    slackCalls
      .filter(({ method }) => method === "chat.stopStream")
      .map(({ body }) => body.get("markdown_text")),
  ).toEqual(["Test digest"]);

  const [saved] = await f.list();
  if (!saved) throw new Error("Schedule was not saved");
  expect(saved).toMatchObject({ status: "active", notes: "" });
  const history = await f.workspace.listScheduleRuns({
    workspaceId: f.team,
    orgId: f.org,
    channelId: channel,
    memberId: creator,
    isAdmin: false,
    scheduleId: saved.id,
  });
  expect(history?.runs).toEqual([
    {
      occurrence: expect.any(Number) as unknown,
      trigger: "test",
      outcome: "done",
      cost: expect.any(Number) as unknown,
      permalink,
    },
  ]);
  const charged = (await f.ledger()).filter(
    (entry) => "taskId" in entry && entry.taskId.startsWith(`schedule:${saved.id}:test:`),
  );
  // Four model steps, each reserved and settled against the creator.
  expect(charged.map(({ kind }) => kind)).toEqual(
    Array.from({ length: 4 }, () => ["reserve", "settle"]).flat(),
  );
  expect(charged.every((entry) => "memberId" in entry && entry.memberId === creator)).toBe(true);
  const settled = charged.reduce(
    (sum, entry) => sum + (entry.kind === "settle" ? entry.amount : 0),
    0,
  );
  // The model cost each step settled; hosted ledger entries add Carl's fee.
  expect(history?.runs[0]?.cost).toBeGreaterThan(0);
  expect(history?.runs[0]?.cost).toBeLessThanOrEqual(settled);
  if (!env.DB) expect(history?.runs[0]?.cost).toBe(settled);
});

it("pauses a disconnected schedule and DMs only its creator without invoking the model", async () => {
  const f = await fixture("disconnected");
  await addGitHub(f);
  const job = await approve(f, twoConnections);
  const model = await observeModel(job);
  const timer = (await f.list())[0]?.timerId;
  if (!timer) throw new Error("Weekly schedule did not arm its next timer");
  await removeGitHub(f);
  slackCalls.length = 0;
  await deliver(job);
  await deliver(job, 2);
  expect(model.doStreamCalls).toHaveLength(0);
  const task = `schedule:${job.scheduleId}:${String(job.occurrence)}`;
  expect((await f.ledger()).some((entry) => "taskId" in entry && entry.taskId === task)).toBe(
    false,
  );
  expect(await f.list()).toMatchObject([{ status: "paused", timerId: null, nextFireAt: null }]);
  await runInDurableObject(f.workspace, async (agent, state) => {
    expect(await agent.getScheduleById(timer)).toBeUndefined();
    expect(
      state.storage.sql
        .exec(
          "SELECT state, attempts, anchor_ts FROM schedule_runs WHERE schedule_id = ? AND occurrence = ?",
          job.scheduleId,
          job.occurrence,
        )
        .toArray(),
    ).toEqual([{ state: "failed", attempts: 1, anchor_ts: null }]);
  });
  expect(
    slackCalls
      .filter(({ method }) => method === "conversations.open")
      .map(({ body }) => body.get("users")),
  ).toEqual([creator]);
  const posts = slackCalls.filter(({ method }) => method.startsWith("chat."));
  expect(posts.map(({ method, body }) => [method, body.get("channel")])).toEqual([
    ["chat.postMessage", dm],
  ]);
  expect(posts[0]?.body.get("text")).toContain(
    `Paused schedule ${job.scheduleId} because its connection \`${githubId}\` is unavailable.`,
  );
  expect(posts[0]?.body.get("text")).toContain(`@carl schedule resume ${job.scheduleId}`);
  await vi.waitFor(async () => {
    const rows = await f.workspace.dashboardActivity({
      workspaceId: f.team,
      memberId: creator,
      orgId: f.org,
    });
    expect(rows.filter(({ kind }) => kind === "schedule")).toMatchObject([
      { taskId: task, status: "failed", link: null },
    ]);
  });
});

it("refuses mixed private and workspace connections in a channel and accepts them in the creator's DM", async () => {
  const f = await fixture("private", "private");
  await addGitHub(f);
  expect(await f.post(twoConnections)).toContain(
    "Linear is a private connection, so this schedule can only post in your DM with Carl.",
  );
  expect(await f.post("confirm")).toContain("You don't have an open schedule draft");
  expect(await f.list()).toEqual([]);
  const preview = await f.post(twoConnections, dm);
  expect(preview).toContain(`Uses the Linear connection (\`${connectionId}\`).`);
  expect(preview).toContain(
    "Its results post only in this DM because it uses a private connection.",
  );
  expect(await f.post("confirm", dm)).toContain("Saved schedule");
  expect(await f.list()).toMatchObject([
    { connectionIds: [connectionId, githubId], creator, channelId: dm },
  ]);
  const [saved] = await f.list();
  if (!saved) throw new Error("Missing private schedule");
  network.use(
    http.post("https://slack.com/api/users.info", async ({ request }) => {
      const user = (await request.formData()).get("user");
      return HttpResponse.json({
        ok: true,
        user: { id: user, team_id: f.team, deleted: false, is_bot: false },
      });
    }),
  );
  const follow = (memberId: typeof creator) =>
    f.workspace.changeScheduleFollow({
      workspaceId: f.team,
      orgId: f.org,
      scheduleId: saved.id,
      memberId,
      action: "follow",
    });
  await expect(follow(memberId.parse("U_FOLLOWER"))).resolves.toBe(
    "I couldn't find that schedule.",
  );
  await expect(follow(creator)).resolves.toContain("uses a private connection");
  await expect(
    f.workspace.offerScheduleHandover({
      workspaceId: f.team,
      orgId: f.org,
      memberId: creator,
      scheduleId: saved.id,
      target: memberId.parse("U_RECIPIENT"),
    }),
  ).resolves.toContain("private connection");
});

it.each(["available", "revoked"] as const)(
  "checks handover and approval resume with the second connection %s",
  async (access) => {
    const f = await fixture(`handover-approval-${access}`);
    await addGitHub(f);
    const recipient = memberId.parse("U_RECIPIENT");
    const call = mockConnection();
    const job = await approve(f, twoConnections);
    const name = scheduleThreadName(job, { channelId: channel, threadTs: null });
    let first = true;
    const model = new FakeLanguageModel({
      doStream: () => {
        const chunks = first
          ? step("write", "call_tool", { name: `${connectionId}/${writeTool}`, arguments: {} })
          : answerParts(answer);
        first = false;
        return Promise.resolve({ stream: simulateReadableStream<StreamPart>({ chunks }) });
      },
    });
    await wireModel(name, model);
    await deliver(job);
    const thread = await getAgentByName(env.THREAD_AGENT, name);
    const approval = await runInDurableObject(thread, (_agent, state) =>
      state.storage.sql
        .exec<{ id: string; requester: string }>(
          "SELECT id, requester FROM approvals WHERE status = 'pending'",
        )
        .one(),
    );
    expect(approval.requester).toBe(creator);

    network.use(
      http.post("https://slack.com/api/users.info", async ({ request }) => {
        const user = (await request.formData()).get("user");
        return HttpResponse.json({
          ok: true,
          user: { id: user, team_id: f.team, deleted: false, is_bot: false },
        });
      }),
      http.post("https://slack.com/api/conversations.info", () =>
        HttpResponse.json({ ok: true, channel: { id: channel } }),
      ),
      http.post("https://slack.com/api/conversations.members", () =>
        HttpResponse.json({ ok: true, members: [recipient] }),
      ),
    );
    const scope = { workspaceId: f.team, scheduleId: job.scheduleId };
    await expect(
      f.workspace.offerScheduleHandover({
        ...scope,
        orgId: f.org,
        memberId: creator,
        target: recipient,
      }),
    ).resolves.toContain("sent the handover offer");
    const offer = slackCalls.findLast(({ method, body }) => {
      const blocks = body.get("blocks");
      return (
        method === "chat.postMessage" &&
        typeof blocks === "string" &&
        blocks.includes("handover:accept")
      );
    });
    expect(offer?.body.get("text")).toContain("Connections: Linear, GitHub.");
    expect(offer?.body.get("text")).not.toContain(connectionId);
    const { offer_id: offerId } = await runInDurableObject(f.workspace, (_agent, state) =>
      state.storage.sql.exec<{ offer_id: string }>("SELECT offer_id FROM schedule_offers").one(),
    );
    if (access === "revoked") {
      await removeGitHub(f);
      await expect(
        f.workspace.offerScheduleHandover({
          ...scope,
          orgId: f.org,
          memberId: creator,
          target: recipient,
        }),
      ).resolves.toContain(`The recipient cannot use connection \`${githubId}\`.`);
    }
    await f.workspace.decideScheduleHandover({
      ...scope,
      memberId: recipient,
      offerId,
      decision: "accept",
    });
    expect((await f.list())[0]?.creator).toBe(access === "available" ? recipient : creator);

    const before = (await f.ledger()).length;
    await thread.decideApproval({
      kind: "approval",
      approvalId: approval.id,
      workspaceId: f.team,
      thread: name,
      memberId: creator,
      decision: "approve",
      cardChannel: dm,
      cardTs: anchor,
    });
    if (access === "revoked") {
      expect(call).not.toHaveBeenCalled();
      expect(model.doStreamCalls).toHaveLength(1);
      expect(await f.ledger()).toHaveLength(before);
      expect(await f.list()).toMatchObject([{ status: "paused", timerId: null }]);
      const history = await f.workspace.listScheduleRuns({
        ...scope,
        orgId: f.org,
        channelId: channel,
        memberId: creator,
        isAdmin: false,
      });
      const run = history?.runs.find(({ trigger }) => trigger === "timer");
      expect(run?.outcome).toBe("failed");
      expect(run?.reason).toContain(githubId);
      return;
    }
    expect(call).toHaveBeenCalledExactlyOnceWith(writeTool);
    const task = `schedule:${job.scheduleId}:${String(job.occurrence)}`;
    const charges = (await f.ledger())
      .slice(before)
      .filter((entry) => "taskId" in entry && entry.taskId === task);
    expect(charges).toContainEqual(expect.objectContaining({ kind: "reserve", memberId: creator }));
    expect(charges).not.toContainEqual(expect.objectContaining({ memberId: recipient }));
  },
);

it("DMs followers only after the final answer and keeps resumed charges with the original owner", async () => {
  const f = await fixture("handover-approval");
  const recipient = memberId.parse("U_RECIPIENT");
  const follower = memberId.parse("U_FOLLOWER");
  const followerDm = "D_FOLLOWER";
  const call = mockConnection();
  const job = await approve(f);
  const scope = { workspaceId: f.team, scheduleId: job.scheduleId };
  network.use(
    http.post("https://slack.com/api/users.info", async ({ request }) => {
      const user = (await request.formData()).get("user");
      return HttpResponse.json({
        ok: true,
        user: { id: user, team_id: f.team, deleted: false, is_bot: false },
      });
    }),
    http.post("https://slack.com/api/conversations.info", () =>
      HttpResponse.json({ ok: true, channel: { id: channel, is_channel: true, is_private: true } }),
    ),
    http.post("https://slack.com/api/conversations.members", () =>
      HttpResponse.json({ ok: true, members: [recipient, follower] }),
    ),
    http.post("https://slack.com/api/conversations.open", async ({ request }) => {
      const user = (await request.formData()).get("users");
      return HttpResponse.json({ ok: true, channel: { id: user === follower ? followerDm : dm } });
    }),
  );
  await expect(
    f.workspace.changeScheduleFollow({
      ...scope,
      orgId: f.org,
      memberId: follower,
      action: "follow",
    }),
  ).resolves.toContain("Following schedule");
  const name = scheduleThreadName(job, { channelId: channel, threadTs: null });
  let first = true;
  const model = new FakeLanguageModel({
    doStream: () => {
      const chunks = first
        ? step("write", "call_tool", { name: `${connectionId}/${writeTool}`, arguments: {} })
        : answerParts(answer);
      first = false;
      return Promise.resolve({ stream: simulateReadableStream<StreamPart>({ chunks }) });
    },
  });
  await wireModel(name, model);
  await deliver(job);
  const followerPosts = () =>
    slackCalls.filter(
      ({ method, body }) => method === "chat.postMessage" && body.get("channel") === followerDm,
    );
  expect(followerPosts()).toEqual([]);
  const thread = await getAgentByName(env.THREAD_AGENT, name);
  const approval = await runInDurableObject(thread, (_agent, state) =>
    state.storage.sql
      .exec<{ id: string; requester: string }>(
        "SELECT id, requester FROM approvals WHERE status = 'pending'",
      )
      .one(),
  );
  expect(approval.requester).toBe(creator);

  await expect(
    f.workspace.offerScheduleHandover({
      ...scope,
      orgId: f.org,
      memberId: creator,
      target: recipient,
    }),
  ).resolves.toContain("sent the handover offer");
  const offer = slackCalls.findLast(({ method, body }) => {
    const blocks = body.get("blocks");
    return (
      method === "chat.postMessage" &&
      typeof blocks === "string" &&
      blocks.includes("handover:accept")
    );
  });
  expect(offer?.body.get("text")).toContain("Connections: Linear.");
  expect(offer?.body.get("text")).not.toContain(connectionId);
  const { offer_id: offerId } = await runInDurableObject(f.workspace, (_agent, state) =>
    state.storage.sql.exec<{ offer_id: string }>("SELECT offer_id FROM schedule_offers").one(),
  );
  await f.workspace.decideScheduleHandover({
    ...scope,
    memberId: recipient,
    offerId,
    decision: "accept",
  });
  expect((await f.list())[0]).toMatchObject({ creator: recipient, followerCount: 1 });
  expect(followerPosts()).toEqual([]);

  const before = (await f.ledger()).length;
  const decision = {
    kind: "approval" as const,
    approvalId: approval.id,
    workspaceId: f.team,
    thread: name,
    memberId: creator,
    decision: "approve" as const,
    cardChannel: dm,
    cardTs: anchor,
  };
  await thread.decideApproval(decision);
  await thread.decideApproval(decision);
  expect(call).toHaveBeenCalledExactlyOnceWith(writeTool);
  expect(followerPosts()).toHaveLength(1);
  expect(followerPosts()[0]?.body.get("markdown_text")).toContain(`\n\n${answer}`);
  const posted = slackCalls.findIndex(
    ({ method, body }) => method === "chat.stopStream" && body.get("markdown_text") === answer,
  );
  expect(posted).toBeGreaterThanOrEqual(0);
  expect(
    slackCalls.findIndex(
      ({ method, body }) => method === "chat.postMessage" && body.get("channel") === followerDm,
    ),
  ).toBeGreaterThan(posted);
  const task = `schedule:${job.scheduleId}:${String(job.occurrence)}`;
  const charges = (await f.ledger())
    .slice(before)
    .filter((entry) => "taskId" in entry && entry.taskId === task);
  expect(charges).toContainEqual(expect.objectContaining({ kind: "reserve", memberId: creator }));
  expect(charges).not.toContainEqual(expect.objectContaining({ memberId: recipient }));
});

/** A job whose first check-in asked to approve a write, in the thread it was confirmed in. */
async function waitingJob(name: string) {
  const f = await fixture(name);
  const call = mockConnection();
  const thread = confirmThread(f);
  const owner = { workspaceId: f.team, orgId: f.org, memberId: creator };
  const day = 24 * 60 * 60_000;
  const refusal = await f.workspace.saveScheduleDraft(
    { ...owner, channelId: channel, threadTs: parent },
    {
      prompt: "Triage the Linear backlog",
      rule: { kind: "interval", minutes: 240 },
      tz: "UTC",
      threadTs: parent,
      connectionIds: [connectionId],
      endAt: Date.now() + 30 * day,
      job: { doneWhen: "It is empty", cap: 5_000_000, plan: [{ step: "Sort", status: "todo" }] },
    },
  );
  expect(refusal).toBeUndefined();
  expect(await f.post("confirm")).toContain("Started job");
  const [saved] = await f.list();
  const [first] = f.send.mock.calls;
  const job = scheduleJob.parse(first?.[0]);
  if (!saved) throw new Error("No job was saved");
  const write = { name: `${connectionId}/${writeTool}`, arguments: {} };
  const progress = { plan: [{ step: "Sort", status: "done" }] };
  const steps = [
    step("write", "call_tool", write),
    step("save", "update_job", progress),
    answerParts("Sorted."),
  ];
  const model = new FakeLanguageModel({
    doStream: ({ prompt }) => {
      const chunks = steps[prompt.filter(({ role }) => role === "tool").length] ?? [];
      return Promise.resolve({ stream: simulateReadableStream<StreamPart>({ chunks }) });
    },
  });
  await wireModel(thread, model);
  await deliver(job);
  const stub = await getAgentByName(env.THREAD_AGENT, thread);
  const approval = await runInDurableObject(stub, (_agent, state) =>
    state.storage.sql
      .exec<{ id: string; expires_at: number }>(
        "SELECT id, expires_at FROM approvals WHERE status = 'pending'",
      )
      .one(),
  );
  const view = async () => {
    const found = await f.workspace.jobStatus({ workspaceId: f.team, scheduleId: saved.id });
    if (!found) throw new Error("The job is missing");
    return found;
  };
  /** Fires the armed timer and tells whether it queued a check-in. */
  const fire = async () => {
    const next = (await f.list()).find(({ id }) => id === saved.id)?.nextFireAt;
    if (next == null) throw new Error("The job is not armed");
    f.send.mockClear();
    await f.workspace.fireJob({ scheduleId: saved.id, occurrence: next });
    return f.send.mock.calls.length > 0;
  };
  const approve = () =>
    stub.decideApproval({
      kind: "approval",
      approvalId: approval.id,
      workspaceId: f.team,
      thread,
      memberId: creator,
      decision: "approve",
      cardChannel: dm,
      cardTs: anchor,
    });
  return { f, call, id: saved.id, approval, view, fire, approve, day, stub };
}

it("keeps a job's check-in waiting for days and finishes it once the owner approves", async () => {
  const { call, approval, view, fire, approve, day } = await waitingJob("job-approval");
  // The request stays open for a week, and no timer starts a check-in meanwhile.
  expect(approval.expires_at).toBeGreaterThan(Date.now() + 6.9 * day);
  for (let count = 0; count < 8; count++) expect(await fire()).toBe(false);
  expect(call).not.toHaveBeenCalled();
  expect((await view()).status).toBe("active");

  await approve();
  expect(call).toHaveBeenCalledExactlyOnceWith(writeTool);
  expect(await view()).toMatchObject({
    status: "active",
    job: { waiting: null, idle: 0, plan: [{ step: "Sort", status: "done" }] },
  });
  await approve();
  expect(call).toHaveBeenCalledOnce();
  expect(await fire()).toBe(true);
});

it("runs nothing that was approved after the job ended", async () => {
  const { f, call, id, approve } = await waitingJob("job-approval-ended");
  expect(await f.post(`job end ${id}`)).toContain("Ended job");
  await approve();
  expect(call).not.toHaveBeenCalled();
});

it("checks in again after an approval request expired", async () => {
  const { call, approval, view, fire, stub } = await waitingJob("job-approval-expired");
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec("UPDATE approvals SET expires_at = 1 WHERE id = ?", approval.id);
  });
  await stub.expireApproval({ id: approval.id });
  expect((await view()).job.waiting).toBeNull();
  expect(call).not.toHaveBeenCalled();
  expect(await fire()).toBe(true);
});
