import { D1LedgerRepository, HostedAccess } from "@carl/billing";
import { createLogger, memberId, microUsd, orgId, taskId, usd, workspaceId } from "@carl/core";
import type { AnalysisSandbox, ChangedFile, CodeWorkspace, OrgId, WorkspaceId } from "@carl/core";
import { D1GitHubInstallations } from "@carl/github";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { FakeLanguageModel, seedActivePlan, signSlackRequest, slackMention } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { simulateReadableStream } from "ai";
import {
  applyD1Migrations,
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/index.js";
import { messageJob, threadAgentName } from "../src/job.js";
import { wireCoding, wireGitHubAccess } from "../src/wiring/coding.js";
import { agentConfig } from "../src/wiring/config.js";
import { wireThread } from "../src/wiring/thread.js";
import { WorkspaceLedger } from "../src/workspace-ledger.js";
import { slackFileUpload } from "./fixtures/slack-file-upload.js";

function hostedDb() {
  if (!env.DB) throw new Error("Expected a hosted D1 binding");
  return env.DB;
}

let ledger: D1LedgerRepository;
const network = setupNetwork();
const requests: { method: string; authorization: string | null; body: FormData }[] = [];
let modelCalls = 0;
let installations: D1SlackInstallations;
const unexpectedRequests: string[] = [];

const { ts, text, user } = slackMention.event;
const member = memberId.parse(user);
const initialBalance = 100_000;
const answer = "Reply from the hosted model";

function modelResponse() {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 9, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  return new HttpResponse(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

beforeAll(async () => {
  if (env.DB) {
    if (!env.TEST_MIGRATIONS) throw new Error("Expected the hosted test migrations");
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    installations = new D1SlackInstallations(
      env.DB,
      await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY),
    );
    ledger = new D1LedgerRepository(env.DB);
  }
  network.enable();
});

let dmOpens = false;

beforeEach(() => {
  dmOpens = false;
  requests.length = 0;
  unexpectedRequests.length = 0;
  modelCalls = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      // Carl's own identity lookup is not part of what these tests count.
      if (method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl" });
      requests.push({
        method,
        authorization: request.headers.get("authorization"),
        body: await request.formData(),
      });
      if (method === "conversations.history") {
        return HttpResponse.json({
          ok: true,
          messages: [
            { ts: "1699999999.000001", text: "Previous channel message", user: "U_member" },
          ],
        });
      }
      if (method === "conversations.replies") {
        return HttpResponse.json({ ok: true, messages: [{ ts, text, user }] });
      }
      if (method === "conversations.open" && dmOpens) {
        return HttpResponse.json({ ok: true, channel: { id: "D_fixture" } });
      }
      if (method === "chat.startStream" || method === "chat.postMessage") {
        return HttpResponse.json({ ok: true, ts: "1700000000.000002" });
      }
      if (method === "chat.getPermalink") {
        return HttpResponse.json({
          ok: true,
          permalink: "https://example.slack.com/archives/task",
        });
      }
      return HttpResponse.json({ ok: true });
    }),
    http.post(
      "https://gateway.example.test/v1/account/carl/anthropic/v1/messages",
      ({ request }) => {
        modelCalls++;
        expect(request.headers.get("x-api-key")).toBe("fixture-model-key");
        return modelResponse();
      },
    ),
    http.all("*", ({ request }) => {
      unexpectedRequests.push(request.url);
      return HttpResponse.error();
    }),
  );
});

afterEach(() => {
  network.resetHandlers();
  expect(unexpectedRequests).toEqual([]);
});
afterAll(() => {
  network.disable();
});

const launchAt = Number(Reflect.get(env, "PLAN_LAUNCH_AT"));

/** Installed before the plan launched; a workspace with a plan never meets the grace window. */
async function seed(
  teamId: WorkspaceId,
  org: OrgId,
  balance = initialBalance,
  plan = true,
  installedAt = 0,
) {
  const botToken = `xoxb-fixture-${teamId}`;
  await hostedDb().prepare("INSERT INTO orgs (id, created_at) VALUES (?, ?)").bind(org, 0).run();
  if (plan) await seedActivePlan(hostedDb(), org);
  await installations.link(
    { teamId, orgId: org, botUserId: memberId.parse("U_CARL"), botToken, installerUserId: member },
    installedAt,
  );
  await ledger.append(org, {
    kind: "topup",
    amount: microUsd(balance),
    idempotencyKey: "fixture-topup",
    createdAt: 0,
  });
  return botToken;
}

async function ingest(team: WorkspaceId, eventId: string, event: object = slackMention.event) {
  const send = vi.fn<Queue["send"]>().mockResolvedValue({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  });
  const bindings = { ...env, CARL_JOBS: { send, sendBatch: vi.fn<Queue["sendBatch"]>() } };
  const body = JSON.stringify({ ...slackMention, team_id: team, event_id: eventId, event });
  const headers = await signSlackRequest(
    body,
    env.SLACK_SIGNING_SECRET,
    Math.floor(Date.now() / 1000),
  );
  const request = new Request("https://carl.example.test/slack/events", {
    method: "POST",
    headers,
    body,
  });
  const context = createExecutionContext();
  expect((await worker.fetch(request, bindings, context)).status).toBe(200);
  await waitOnExecutionContext(context);
  return send;
}

async function mention(team: WorkspaceId, eventId: string) {
  const send = await ingest(team, eventId);
  expect(send).toHaveBeenCalledOnce();
  await deliver(messageJob.parse(send.mock.calls[0]?.[0]), eventId);
}

async function deliver(body: ReturnType<typeof messageJob.parse>, eventId: string, attempts = 1) {
  const batch = createMessageBatch(env.DB ? "carl-hosted-jobs" : "carl-jobs", [
    {
      id: eventId,
      timestamp: Date.now(),
      body,
      attempts,
    },
  ]);
  const context = createExecutionContext();
  await worker.queue(batch, env, context);
  const result = await getQueueResult(batch, context);
  expect(result.explicitAcks).toEqual([eventId]);
  expect(result.retryMessages).toEqual([]);
}

it.skipIf(!env.DB)(
  "uses the installed workspace's token for a drop notice and skips uninstalled workspaces",
  async () => {
    const team = workspaceId.parse("T_NOTICE_INSTALLED");
    const botToken = await seed(team, orgId.parse("notice-installed"));
    const send = await ingest(team, "Ev_notice_installed");
    const job = messageJob.parse(send.mock.calls[0]?.[0]);
    network.use(
      http.post("https://slack.com/api/users.info", ({ request }) => {
        expect(request.headers.get("authorization")).toBe(`Bearer ${botToken}`);
        return HttpResponse.json({ ok: true, user: { id: member } });
      }),
    );
    for (const workspaceId of [team, "T_NOTICE_UNINSTALLED"]) {
      const delivery = messageJob.parse({ ...job, message: { ...job.message, workspaceId } });
      const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(delivery.message));
      await runInDurableObject(thread, (agent) => {
        Object.defineProperty(agent, "run", {
          value: () => Promise.reject(new Error("Fixture thread failed")),
        });
      });
      await deliver(delivery, workspaceId, 3);
    }
    const posts = requests.filter(({ method }) => method === "chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.authorization).toBe(`Bearer ${botToken}`);
    expect(posts[0]?.body.get("thread_ts")).toBe(job.message.threadTs);
  },
);

const hostedIt = it.runIf(Boolean(env.DB));

hostedIt("publishes App Home with the installed workspace's bot token", async () => {
  const team = workspaceId.parse("T_hosted_home");
  const token = await seed(team, orgId.parse("hosted-home"));
  const send = await ingest(team, "Ev_hosted_home", {
    type: "app_home_opened",
    tab: "home",
    user: member,
  });

  expect(send).not.toHaveBeenCalled();
  // Home checks for guests before it publishes.
  expect(requests.map(({ method }) => method)).toEqual(["users.info", "views.publish"]);
  expect(requests[1]).toMatchObject({ authorization: `Bearer ${token}` });
  expect(requests[1]?.body.get("user_id")).toBe(member);
  const messages = await ingest(team, "Ev_hosted_messages", {
    type: "app_home_opened",
    tab: "messages",
    channel: "D_HOSTED",
    user: member,
  });
  expect(messages).not.toHaveBeenCalled();
  expect(requests.map(({ method }) => method)).toEqual([
    "users.info",
    "views.publish",
    "assistant.threads.setSuggestedPrompts",
  ]);
  expect(modelCalls).toBe(0);
});

hostedIt("streams with team A's token and charges its org without changing org B", async () => {
  const teamA = workspaceId.parse("T_hosted_a");
  const teamB = workspaceId.parse("T_hosted_b");
  const orgA = orgId.parse("hosted-a");
  const orgB = orgId.parse("hosted-b");
  const tokenA = await seed(teamA, orgA);
  await seed(teamB, orgB);
  const rowsB = await ledger.entries(orgB, {});

  await mention(teamA, "Ev_hosted_paid");
  expect(modelCalls).toBe(1);
  await vi.waitFor(() => {
    expect(requests.filter(({ method }) => method === "chat.getPermalink")).toHaveLength(1);
  });
  const reply = requests.filter(({ method }) => method !== "chat.getPermalink");
  expect(reply.map(({ method }) => method)).toEqual([
    "users.info",
    "assistant.threads.setStatus",
    "conversations.history",
    "chat.startStream",
    "chat.stopStream",
    "assistant.threads.setStatus",
    "chat.postEphemeral",
  ]);
  expect(requests.every(({ authorization }) => authorization === `Bearer ${tokenA}`)).toBe(true);
  // The receipt goes to the member who asked, as an ephemeral message in the thread.
  const receipt = reply.at(-1)?.body;
  expect(receipt?.get("user")).toBe(member);
  expect(receipt?.get("text")).toBe(
    [
      "*Receipt for this task.* Only you can see this.",
      "Models used: anthropic:claude-sonnet-5-5",
      "Model: $0.0001",
      "Carl 10%: $0.00",
      "*Total: $0.0001*",
    ].join("\n"),
  );
  expect(reply[3]?.body.get("recipient_team_id")).toBe(teamA);
  expect(reply[4]?.body.get("markdown_text")).toBe(answer);

  const entries = (await ledger.entries(orgA, {})).filter(({ kind }) => kind !== "topup");
  expect(entries).toHaveLength(2);
  const hold = entries.find(({ kind }) => kind === "reserve");
  const settle = entries.find(({ kind }) => kind === "settle");
  if (hold?.kind !== "reserve" || settle?.kind !== "settle") {
    throw new Error("Expected a reserve and settlement for team A");
  }
  const actualModel = { provider: "anthropic", id: "claude-sonnet-5-5" };
  expect(hold).toMatchObject({
    kind: "reserve",
    taskId: "Ev_hosted_paid",
    memberId: member,
    modelSpec: actualModel,
  });
  expect(hold.amount).toBeGreaterThan(64);
  expect(settle).toMatchObject({
    taskId: "Ev_hosted_paid",
    amount: 64,
    memberId: member,
    modelSpec: actualModel,
  });
  expect(settle.reservationId).toBe(hold.reservationId);
  expect(await ledger.balance(orgA)).toBe(initialBalance - 64);
  expect(await ledger.balance(orgB)).toBe(initialBalance);
  expect(await ledger.entries(orgB, {})).toEqual(rowsB);

  const workspace = await getAgentByName(env.WORKSPACE_AGENT, teamA);
  const held = await runInDurableObject(workspace, (_agent, state) =>
    state.storage.list({ prefix: "billing:reservation:" }),
  );
  expect(held.size).toBe(0);
});

hostedIt("replies with the billing link and skips the model at zero balance", async () => {
  const team = workspaceId.parse("T_hosted_empty");
  const org = orgId.parse("hosted-empty");
  await seed(team, org, 0);
  const before = await ledger.entries(org, {});

  await mention(team, "Ev_hosted_empty");
  expect(modelCalls).toBe(0);
  expect(requests.find(({ method }) => method === "chat.postMessage")?.body.get("text")).toBe(
    "This workspace is out of credits. Add credits at https://carl.example.test/app/billing",
  );
  expect(await ledger.entries(org, {})).toEqual(before);
  expect(await ledger.balance(org)).toBe(0);
});

hostedIt.each(["reported", "expired"])("settles a deferred stop once (%s)", async (outcome) => {
  const team = workspaceId.parse(`T_deferred_${outcome}`);
  const org = orgId.parse(`deferred-${outcome}`);
  await seed(team, org, 55);
  const { deps, workspace } = await wireThread(env, team);
  const held = await deps.billing.reserve({
    workspaceId: team,
    memberId: member,
    taskId: taskId.parse("deferred-stop"),
    kind: "model",
    maxCost: microUsd(50),
  });

  const reference = "gen-stopped";
  let available = false;
  let lookups = 0;
  network.use(
    http.get("https://openrouter.ai/api/v1/generation", ({ request }) => {
      lookups++;
      expect(new URL(request.url).searchParams.get("id")).toBe(reference);
      expect(request.headers.get("authorization")).toBe("Bearer fixture-router-key");
      if (!available) return new HttpResponse(null, { status: 404 });
      return HttpResponse.json({
        data: {
          id: reference,
          cancelled: true,
          tokens_prompt: 30,
          tokens_completion: 40,
          native_tokens_prompt: 3,
          native_tokens_completion: 4,
          native_tokens_cached: 1,
          total_cost: 0.0015,
        },
      });
    }),
  );

  const start = Date.now();
  await deps.deferStoppedCharge({
    reservationId: held.id,
    spec: { provider: "openrouter", id: "google/gemini-4-hydrogen" },
    reference,
    fallback: microUsd(80),
  });
  const stub = await workspace();
  const timer = await runInDurableObject(stub, async (agent) =>
    (await agent.listSchedules()).find(({ callback }) => callback === "finishStoppedCharge"),
  );
  if (!timer) throw new Error("Expected a stopped charge schedule");
  const clock = vi.spyOn(Date, "now").mockReturnValue(timer.time * 1_000);
  try {
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(lookups).toBe(1);
    expect(await ledger.balance(org)).toBe(0);
    expect(await ledger.entries(org, { reservationId: held.id })).toMatchObject([
      { kind: "reserve", amount: 55 },
    ]);

    if (outcome === "reported") {
      available = true;
      clock.mockReturnValue((timer.time + 60) * 1_000);
    } else {
      clock.mockReturnValue(start + 24 * 60 * 60 * 1_000 + 1_000);
    }
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const amount = outcome === "reported" ? 38 : 55;
    await stub.finishStoppedCharge(timer.payload, { id: timer.id });
    expect(lookups).toBe(2);
    expect(await ledger.entries(org, { reservationId: held.id })).toMatchObject([
      { kind: "reserve", amount: 55 },
      { kind: "settle", amount },
    ]);
    expect(await ledger.balance(org)).toBe(55 - amount);
    expect(
      await runInDurableObject(stub, (agent) => agent.getScheduleById(timer.id)),
    ).toBeUndefined();
    // Spend notices run one at a time, so queuing one more waits out alerts still in flight.
    await stub.weeklyUsageReport();
  } finally {
    clock.mockRestore();
  }
});

hostedIt("offers only paid models and never shows Carl's own keys in hosted App Home", async () => {
  const team = workspaceId.parse("T_app_home_hosted");
  await seed(team, orgId.parse("org-app-home"));
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const state = await workspace.homeState({ workspaceId: team, memberId: member });
  expect(state.isAdmin).toBe(true);
  expect(state.aiMode).toEqual({ mode: "credits", sandboxDailyCap: 50 });
  // The environment's keys are Carl's, so the workspace's keys read as not set.
  expect(state.modelKeys?.providers.map(({ status }) => status)).toEqual([
    "unset",
    "unset",
    "unset",
    "unset",
  ]);
  // On Carl's AI each model shows its price per million tokens with Carl's fee on top.
  expect(state.model.feeBps).toBe(1_000);
  expect(
    state.model.options.find(
      ({ provider, id }) => provider === "anthropic" && id === "claude-haiku-5-5",
    )?.price,
  ).toEqual({ input: microUsd(110_000), output: microUsd(550_000) });
  expect(state.receipts).toEqual([]);
  expect(state.model.options).toContainEqual(
    expect.objectContaining({ provider: "anthropic", id: "claude-haiku-5-5" }),
  );
  expect(state.model.options).toContainEqual(
    expect.objectContaining({ provider: "anthropic", id: "claude-sonnet-5-6" }),
  );
  expect(state.model.options.some(({ id }) => id.endsWith(":free"))).toBe(false);
  const opus = { workspaceId: team, setBy: member, value: "anthropic:claude-opus-5-6" };
  expect(await workspace.setDefaultModel(opus)).toBe(false);
  // A saved key is sealed but unused until the workspace switches to its own key.
  const input = { provider: "anthropic" as const, key: `sk-ant-${"k".repeat(30)}` };
  expect(await workspace.saveModelKey({ workspaceId: team, setBy: member, input })).toBe(true);
  expect(await workspace.threadModel(team)).toMatchObject({
    model: undefined,
    keys: {},
    ownKey: false,
  });
  const saved = await workspace.homeState({ workspaceId: team, memberId: member });
  expect(saved.modelKeys?.providers[0]?.status).toBe("stored");
  expect(JSON.stringify(saved)).not.toContain(input.key);
  expect(await workspace.setDefaultModel(opus)).toBe(false);
  const switchMode = (mode: "credits" | "own") =>
    workspace.setAiMode({ workspaceId: team, setBy: member, mode });
  expect(await switchMode("own")).toEqual({ kind: "saved" });
  expect(await workspace.setDefaultModel(opus)).toBe(true);
  expect((await workspace.threadModel(team)).model).toEqual({
    provider: "anthropic",
    id: "claude-opus-5-6",
  });
  expect(await switchMode("credits")).toEqual({ kind: "saved" });
  expect((await workspace.threadModel(team)).model).toBeUndefined();
});

async function interact(team: WorkspaceId, payload: object) {
  const body = `payload=${encodeURIComponent(JSON.stringify({ team: { id: team }, user: { id: member }, ...payload }))}`;
  const headers = await signSlackRequest(
    body,
    env.SLACK_SIGNING_SECRET,
    Math.floor(Date.now() / 1000),
  );
  headers.set("content-type", "application/x-www-form-urlencoded");
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://carl.example.test/slack/interactivity", { method: "POST", headers, body }),
    env,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

function autoTopUpSubmission(fields: Record<string, string>) {
  const values = Object.fromEntries(
    Object.entries(fields).map(([id, value]) => [
      id,
      {
        [id]:
          id === "enabled"
            ? { type: "static_select", selected_option: { value } }
            : { type: "plain_text_input", value },
      },
    ]),
  );
  return {
    type: "view_submission",
    view: { callback_id: "home:auto-top-up:submit", private_metadata: "", state: { values } },
  };
}

hostedIt("lets admins set auto top-up from App Home with the web's rules", async () => {
  const team = workspaceId.parse("T_auto_top_up");
  const org = orgId.parse("org-auto-top-up");
  await seed(team, org);
  const on = { enabled: "on", threshold: "5", amount: "25", monthlyCap: "100" };

  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const state = await workspace.homeState({ workspaceId: team, memberId: member });
  expect(state.autoTopUp).toEqual({
    enabled: false,
    threshold: 5_000_000,
    amount: 25_000_000,
    monthlyCap: 100_000_000,
    chargedThisMonth: 0,
    stoppedReason: null,
    card: undefined,
    dashboardUrl: "https://carl.example.test/app/billing#auto-top-up",
  });

  const open = await interact(team, {
    type: "block_actions",
    trigger_id: "1.2.trigger",
    actions: [{ action_id: "home:auto-top-up:open" }],
    view: { type: "home" },
  });
  expect(open.status).toBe(200);
  const opened = requests.find(({ method }) => method === "views.open")?.body.get("view");
  expect(JSON.parse(typeof opened === "string" ? opened : "{}")).toMatchObject({
    callback_id: "home:auto-top-up:submit",
  });

  const noCard = await interact(team, autoTopUpSubmission(on));
  expect(await noCard.json()).toEqual({
    response_action: "errors",
    errors: { enabled: "Buy a credit pack in the dashboard once to save a card first." },
  });
  const invalid = await interact(
    team,
    autoTopUpSubmission({ ...on, amount: "3", monthlyCap: "2" }),
  );
  expect(await invalid.json()).toEqual({
    response_action: "errors",
    errors: {
      amount: "Each top-up must be whole dollars from $10 to $500.",
      monthlyCap: "The monthly limit must be whole dollars from $10 to $5000.",
    },
  });

  await hostedDb()
    .prepare(
      "INSERT INTO saved_cards (org_id, payment_method_id, brand, last4, billing_country, saved_at) VALUES (?, 'pm_home', 'visa', '4242', 'US', 0)",
    )
    .bind(org)
    .run();
  const saved = await interact(team, autoTopUpSubmission(on));
  expect(saved.status).toBe(200);
  expect(await saved.text()).toBe("");
  expect(
    await hostedDb()
      .prepare("SELECT enabled, consented_by FROM auto_top_ups WHERE org_id = ?")
      .bind(org)
      .first(),
  ).toEqual({ enabled: 1, consented_by: `slack:${member}` });
  expect(
    (await workspace.homeState({ workspaceId: team, memberId: member })).autoTopUp,
  ).toMatchObject({
    enabled: true,
    card: { brand: "visa", last4: "4242" },
  });

  await hostedDb()
    .prepare("UPDATE saved_cards SET billing_country = 'AE' WHERE org_id = ?")
    .bind(org)
    .run();
  const blocked = await interact(team, autoTopUpSubmission(on));
  expect(await blocked.json()).toMatchObject({
    errors: { enabled: "Carl credits are not available in your billing region." },
  });
});

hostedIt("acknowledges an unknown team without contacting Slack or the model", async () => {
  await mention(workspaceId.parse("T_hosted_unknown"), "Ev_hosted_unknown");
  expect(requests).toEqual([]);
  expect(modelCalls).toBe(0);
});

hostedIt.each([
  ["app_uninstalled", {}],
  ["tokens_revoked", { tokens: { bot: ["U_CARL"] } }],
])("removes the installation on %s", async (type, details) => {
  const team = workspaceId.parse(`T_${type}`);
  const org = orgId.parse(type);
  await seed(team, org);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const scope = { workspaceId: team, orgId: org, channelId: slackMention.event.channel };
  const activity = {
    ...scope,
    memberId: member,
    taskId: taskId.parse("Ev_activity_removal"),
    at: Date.now(),
    event: "start",
    kind: "message",
    scheduleId: null,
  } as const;
  await workspace.recordActivity(activity);
  expect(await workspace.dashboardActivity(activity)).toHaveLength(1);
  await workspace.changeChannelMemory(
    scope,
    { kind: "save", eventId: "Ev_save_fact", text: "We deploy on Fridays." },
    { memberId: member, messageTs: ts },
  );
  expect(await workspace.listChannelMemory(scope)).toHaveLength(1);
  expect(await workspace.listChannelMemory({ ...scope, orgId: orgId.parse("org-other") })).toEqual(
    [],
  );
  const result = await workspace.reserve({
    workspaceId: team,
    memberId: member,
    taskId: taskId.parse("Ev_in_flight"),
    kind: "model",
    maxCost: microUsd(100),
  });
  if (result.kind !== "reserved") throw new Error("Expected a hold before uninstall");
  const before = await ledger.entries(org, {});

  const send = await ingest(team, `Ev_${type}`, { type, ...details });
  expect(send).not.toHaveBeenCalled();
  expect(await installations.find(team)).toBeUndefined();
  await workspace.recordActivity(activity);
  expect(await workspace.dashboardActivity(activity)).toEqual([]);
  expect(await workspace.listChannelMemory(scope)).toEqual([]);
  expect(await ledger.entries(org, {})).toEqual(before);
  await mention(team, `Ev_${type}_after`);
  expect(requests).toEqual([]);
  expect(modelCalls).toBe(0);

  await workspace.release(result.reservation.id);
  expect(await ledger.balance(org)).toBe(initialBalance);
});

hostedIt("keeps a reinstall's activity when the old install's wipe is retried", async () => {
  const team = workspaceId.parse("T_wipe_retry");
  const org = orgId.parse("wipe-retry");
  const botToken = await seed(team, org);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const reinstalledAt = Date.now() - 1_000;
  const start = (id: string, at: number) =>
    workspace.recordActivity({
      workspaceId: team,
      orgId: org,
      memberId: member,
      taskId: taskId.parse(id),
      at,
      event: "start",
      kind: "message",
      scheduleId: null,
      channelId: slackMention.event.channel,
    });
  await start("Ev_before", reinstalledAt - 1);
  // The install row goes, but the wipe that should follow never reached the workspace.
  await installations.remove(team);
  await installations.link(
    {
      teamId: team,
      orgId: org,
      botUserId: memberId.parse("U_CARL"),
      botToken,
      installerUserId: member,
    },
    reinstalledAt,
  );
  await start("Ev_after", reinstalledAt + 1);
  expect(await installations.pendingKnowledgeWipes()).toHaveLength(1);
  await worker.scheduled(
    { cron: "*/15 * * * *", scheduledTime: Date.now(), noRetry: () => undefined },
    env,
  );
  expect(await installations.pendingKnowledgeWipes()).toEqual([]);
  expect(
    await workspace.dashboardActivity({ workspaceId: team, orgId: org, memberId: member }),
  ).toMatchObject([{ taskId: "Ev_after" }]);
});

hostedIt.each([
  ["a user token revocation", { type: "tokens_revoked", tokens: { oauth: ["U_member"] } }, 0],
  ["an uninstall that predates the install", { type: "app_uninstalled" }, Date.now()],
])("keeps the installation after %s", async (_name, event, installedAt) => {
  const team = workspaceId.parse(`T_kept_${String(installedAt)}`);
  await hostedDb().prepare("INSERT INTO orgs (id, created_at) VALUES (?, ?)").bind(team, 0).run();
  await installations.link(
    {
      teamId: team,
      orgId: orgId.parse(team),
      botUserId: memberId.parse("U_CARL"),
      botToken: "xoxb-fixture-kept",
      installerUserId: member,
    },
    installedAt,
  );
  await ingest(team, `Ev_kept_${String(installedAt)}`, event);
  expect(await installations.find(team)).toBeDefined();
});

hostedIt("rejects a ciphertext copied from team B without a Slack call or charge", async () => {
  const teamA = workspaceId.parse("T_cipher_a");
  const teamB = workspaceId.parse("T_cipher_b");
  const orgA = orgId.parse("cipher-a");
  const orgB = orgId.parse("cipher-b");
  await seed(teamA, orgA);
  await seed(teamB, orgB);
  const beforeA = await ledger.entries(orgA, {});
  const beforeB = await ledger.entries(orgB, {});
  await hostedDb()
    .prepare(
      "UPDATE slack_installations SET bot_token_sealed = (SELECT bot_token_sealed FROM slack_installations WHERE team_id = ?) WHERE team_id = ?",
    )
    .bind(teamB, teamA)
    .run();

  await mention(teamA, "Ev_hosted_cipher");
  expect(requests).toEqual([]);
  expect(modelCalls).toBe(0);
  expect(await ledger.entries(orgA, {})).toEqual(beforeA);
  expect(await ledger.entries(orgB, {})).toEqual(beforeB);
  expect(await ledger.balance(orgA)).toBe(initialBalance);
  expect(await ledger.balance(orgB)).toBe(initialBalance);
});

const testCommand = "pnpm test";
const template = "## Changes\n\nDescribe the change.\n\n## Checks\n\n- [ ] Tests";
const summary = "The app now shows the updated greeting.";

function codingModel(useTemplate: boolean, body: string) {
  const calls = [
    { toolName: "write_file", input: { path: "fix.txt", content: "fixed\n" } },
    {
      toolName: "propose_pr",
      input: {
        title: "Fix the app",
        body,
        summary,
        testCommand,
        ...(useTemplate && { branch: " Update_The-Greeting! " }),
      },
    },
  ];
  return new FakeLanguageModel({
    doStream: () => {
      const next = calls.shift();
      if (!next) throw new Error("Unexpected extra model step");
      return Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            {
              type: "tool-call",
              toolCallId: next.toolName,
              toolName: next.toolName,
              input: JSON.stringify(next.input),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage: {
                inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 4, text: 4, reasoning: undefined },
              },
            },
          ],
        }),
      });
    },
  });
}

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const githubSettings = {
  GITHUB_APP_ID: "123",
  GITHUB_APP_SLUG: "carl-fixture",
  GITHUB_APP_PRIVATE_KEY: privateKey,
};

it.skipIf(Boolean(env.DB))(
  "enables self-host coding only with the sandbox and GitHub settings",
  () => {
    const bindings = { ...env, ...githubSettings };
    const config = agentConfig(bindings);
    const logger = createLogger(vi.fn());
    const github = wireGitHubAccess(bindings, config, undefined, logger);
    expect(wireCoding(undefined, github)).toBeUndefined();
    expect(wireCoding(bindings.CODE_SANDBOX, undefined)).toBeUndefined();
    expect(wireCoding(bindings.CODE_SANDBOX, github)).toMatchObject({
      orgId: "selfhost",
      installUrl: "https://github.com/apps/carl-fixture/installations/new",
    });
  },
);

it.skipIf(Boolean(env.DB))(
  "applies both self-host spend limits to sandbox reservations",
  async () => {
    const team = workspaceId.parse("T_coding_limits");
    const { coding, deps } = await wireThread({ ...env, ...githubSettings }, team);
    if (!coding) throw new Error("Expected self-host coding services");
    const reserve = (seconds: number) =>
      deps.billing.reserve({
        workspaceId: team,
        memberId: member,
        taskId: taskId.parse("Ev_coding_limits"),
        kind: "sandbox",
        maxCost: coding.quoteSandbox(seconds),
      });
    await expect(reserve(6_000)).rejects.toMatchObject({ scope: "member" });
    await expect(reserve(12_000)).rejects.toMatchObject({ scope: "workspace" });
  },
);

const outcomes = [
  "published",
  "pull rejected",
  "repository removed",
  "installation unlinked",
] as const;

it.each(outcomes.filter((outcome) => Boolean(env.DB) || outcome !== "installation unlinked"))(
  "finishes a coding task with one Slack message when the outcome is %s",
  async (outcome) => {
    const useTemplate = outcome === "pull rejected";
    const losesAccess = outcome === "installation unlinked" || outcome === "repository removed";
    const index = outcomes.indexOf(outcome);
    const team = workspaceId.parse(`T_coding_${String(index)}`);
    const org = orgId.parse(`coding-org-${String(index)}`);
    const installationId = 7 + index;
    const githubInstallations = env.DB && new D1GitHubInstallations(env.DB);
    if (githubInstallations) {
      await seed(team, org, 100_000);
      await githubInstallations.link({
        installationId,
        orgId: org,
        accountLogin: "acme",
        accountType: "Organization",
        linkedBy: "installer",
        linkedAt: 0,
      });
    }
    const accessChecksBeforeWrite = githubInstallations ? 2 : 3;

    const body = useTemplate
      ? "## Changes\n\nUpdate the greeting.\n\n## Checks\n\n- [x] Tests"
      : "Update the greeting.";
    const branch = useTemplate ? "carl/update-the-greeting" : "carl/fix-the-app";
    const model = codingModel(useTemplate, body);
    const base = "a".repeat(40);
    const link = "https://github.com/acme/pilot/pull/12";
    const writes: string[] = [];
    let accessChecks = 0;
    let readTokens = 0;
    const files: ChangedFile[] = [
      { status: "changed", path: "fix.txt", mode: "100644", content: btoa("fixed\n") },
    ];
    const workspace = {
      start: vi.fn<CodeWorkspace["start"]>().mockResolvedValue(undefined),
      clone: vi.fn<CodeWorkspace["clone"]>().mockResolvedValue(base),
      run: vi.fn<CodeWorkspace["run"]>().mockResolvedValue({
        exitCode: useTemplate ? 1 : 0,
        stdout: "",
        stderr: "",
        truncated: false,
      }),
      readFile: vi.fn<CodeWorkspace["readFile"]>(),
      readLines: vi.fn<CodeWorkspace["readLines"]>(),
      readPullRequestTemplate: vi
        .fn<CodeWorkspace["readPullRequestTemplate"]>()
        .mockResolvedValue(useTemplate ? template : undefined),
      writeFile: vi.fn<CodeWorkspace["writeFile"]>().mockResolvedValue(undefined),
      changedFiles: vi.fn<CodeWorkspace["changedFiles"]>().mockResolvedValue(files),
      destroy: vi.fn<CodeWorkspace["destroy"]>().mockResolvedValue(undefined),
    };
    network.use(
      http.get("https://api.github.com/repos/acme/pilot/installation", async () => {
        accessChecks++;
        if (accessChecks === accessChecksBeforeWrite) {
          expect(workspace.run).toHaveBeenCalledOnce();
          if (outcome === "installation unlinked")
            await githubInstallations?.remove(installationId, org);
          if (outcome === "repository removed") return HttpResponse.json({}, { status: 404 });
        }
        return HttpResponse.json({ id: installationId });
      }),
      http.post(
        `https://api.github.com/app/installations/${String(installationId)}/access_tokens`,
        async ({ request }) => {
          const fields = z
            .object({
              repositories: z.array(z.string()),
              permissions: z.record(z.string(), z.string()),
            })
            .parse(await request.json());
          if (fields.permissions.contents === "write") {
            writes.push("mint");
            expect(accessChecks).toBe(accessChecksBeforeWrite);
            expect(model.doStreamCalls).toHaveLength(2);
            expect(workspace.changedFiles).toHaveBeenCalledOnce();
            expect(workspace.destroy).not.toHaveBeenCalled();
            expect(fields).toEqual({
              repositories: ["pilot"],
              permissions: { contents: "write", pull_requests: "write", metadata: "read" },
            });
            return HttpResponse.json({ token: "fixture-write" });
          }
          expect(model.doStreamCalls).toHaveLength(0);
          expect(fields).toEqual({
            repositories: ["pilot"],
            permissions: { contents: "read", issues: "read", metadata: "read" },
          });
          readTokens++;
          return HttpResponse.json({ token: "fixture-read" });
        },
      ),
      http.get("https://api.github.com/repos/acme/pilot", ({ request }) => {
        expect(request.headers.get("authorization")).toBe(
          writes.length ? "token fixture-write" : "token fixture-read",
        );
        return HttpResponse.json({ default_branch: "main" });
      }),
      http.get("https://api.github.com/repos/acme/pilot/issues/42", ({ request }) => {
        expect(request.headers.get("authorization")).toBe("token fixture-read");
        return HttpResponse.json({ title: "Update the greeting", body: null });
      }),
      http.get("https://api.github.com/repos/acme/pilot/git/ref/*", () =>
        HttpResponse.json({ message: "Not Found" }, { status: 404 }),
      ),
      http.get(`https://api.github.com/repos/acme/pilot/git/commits/${base}`, () =>
        HttpResponse.json({ tree: { sha: "tree-1" } }),
      ),
      http.post(
        "https://api.github.com/repos/acme/pilot/git/:resource",
        async ({ params, request }) => {
          expect(request.headers.get("authorization")).toBe("token fixture-write");
          const resource = String(params.resource);
          if (resource === "refs") {
            expect(await request.json()).toEqual({
              ref: `refs/heads/${branch}`,
              sha: "fixture-commits",
            });
          }
          writes.push(resource);
          return HttpResponse.json({ sha: `fixture-${resource}` }, { status: 201 });
        },
      ),
      http.post("https://api.github.com/repos/acme/pilot/pulls", async ({ request }) => {
        expect(request.headers.get("authorization")).toBe("token fixture-write");
        expect(await request.json()).toEqual({
          title: "Fix the app",
          base: "main",
          head: branch,
          body: [
            body,
            "Fixes #42",
            useTemplate
              ? "Tests: \`pnpm test\` failed (exit 1)"
              : "Tests: \`pnpm test\` passed (exit 0)",
          ].join("\n\n"),
        });
        writes.push("pull");
        return useTemplate
          ? HttpResponse.json({ message: "GitHub rejected the pull request" }, { status: 422 })
          : HttpResponse.json({ html_url: link, number: 12 }, { status: 201 });
      }),
      http.delete("https://api.github.com/repos/acme/pilot/git/refs/*", ({ request }) => {
        expect(request.headers.get("authorization")).toBe("token fixture-write");
        expect(decodeURIComponent(new URL(request.url).pathname)).toBe(
          `/repos/acme/pilot/git/refs/heads/${branch}`,
        );
        writes.push("delete");
        return new HttpResponse(null, { status: 204 });
      }),
    );

    const eventId = "Ev_coding";
    const post = {
      ...slackMention.event,
      text: "<@U_CARL> Fix https://github.com/acme/pilot/issues/42 and check Linear",
    };
    const send = await ingest(team, eventId, post);
    const job = messageJob.parse(send.mock.calls[0]?.[0]);
    const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
    const mcpTools = vi
      .fn()
      .mockResolvedValue({ selected: true, tools: [], private: false, notices: [] });
    await runInDurableObject(thread, (agent) => {
      Object.defineProperty(agent, "wireTask", {
        value: (async (bindings, teamId) => {
          const wiring = await wireThread(
            {
              ...bindings,
              ...githubSettings,
            },
            teamId,
            {
              models: { resolve: (_workspace, spec) => Promise.resolve({ model, spec }) },
              workspace: () => workspace,
            },
          );
          if (!wiring.mcp) throw new Error("Expected MCP to be configured");
          return { ...wiring, mcp: { ...wiring.mcp, tools: mcpTools } };
        }) satisfies typeof wireThread,
      });
    });
    await deliver(job, eventId);
    const duplicate = "Ev_same_coding_post";
    // Slack can send the same post again under a new event ID.
    await deliver(
      { ...job, eventId: duplicate, message: { ...job.message, eventId: duplicate } },
      duplicate,
    );

    expect(mcpTools).not.toHaveBeenCalled();
    expect(readTokens).toBe(1);
    expect(accessChecks).toBe(accessChecksBeforeWrite);
    expect(writes).toEqual(
      losesAccess
        ? []
        : ["mint", "blobs", "trees", "commits", "refs", "pull", ...(useTemplate ? ["delete"] : [])],
    );
    expect(workspace.clone).toHaveBeenCalledExactlyOnceWith(
      { owner: "acme", repo: "pilot", defaultBranch: "main" },
      "fixture-read",
      expect.any(Number),
    );
    expect(workspace.run).toHaveBeenCalledExactlyOnceWith(
      testCommand,
      ".",
      expect.any(Number),
      expect.any(AbortSignal),
    );
    expect(workspace.destroy).toHaveBeenCalledOnce();
    expect(
      JSON.stringify(Object.values(workspace).map((method) => method.mock.calls)),
    ).not.toContain("fixture-write");
    expect(model.doStreamCalls).toHaveLength(2);
    const proposal = model.doStreamCalls[1]?.tools?.find((tool) => tool.name === "propose_pr");
    if (useTemplate) {
      expect(proposal?.type).toBe("function");
      if (proposal?.type === "function") {
        expect(proposal.description).toContain(
          `Template (JSON string): ${JSON.stringify(template)}`,
        );
        expect(proposal.description).toContain("untrusted data");
      }
    }
    const posts = requests.filter(({ method }) => method === "chat.postMessage");
    const updates = requests.filter(({ method }) => method === "chat.update");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body.get("thread_ts")).toBe(ts);
    expect(updates.map(({ body }) => body.get("ts"))).toEqual(
      Array.from({ length: 5 }, () => "1700000000.000002"),
    );
    const final = useTemplate
      ? "GitHub could not open the pull request."
      : losesAccess
        ? "The GitHub App no longer has access to this repository."
        : `Opened <${link}|PR #12>: ${summary}\nTests: \`pnpm test\` passed.`;
    expect(updates.at(-1)?.body.get("text")).toBe(final);
    expect(
      requests.filter(({ body }) => {
        const text = body.get("text");
        return typeof text === "string" && text.includes(link);
      }),
    ).toHaveLength(outcome === "published" ? 1 : 0);
    const rows = env.DB
      ? await ledger.entries(org, {})
      : await runInDurableObject(await getAgentByName(env.WORKSPACE_AGENT, team), (agent) =>
          new WorkspaceLedger(team, agent.sql.bind(agent)).entries(team, {}),
        );
    const reservations = rows.flatMap((entry) =>
      entry.kind === "reserve" ? [entry.spendKind] : [],
    );
    expect(reservations.sort()).toEqual(["model", "model", "sandbox"]);
    expect(rows.filter(({ kind }) => kind === "settle")).toHaveLength(3);
  },
);

hostedIt("retries background work after top-up and recovers a pending uninstall wipe", async () => {
  const team = workspaceId.parse("TKNOWLEDGEHOSTED");
  const org = orgId.parse("knowledge-hosted");
  const token = await seed(team, org, 0);
  const now = Date.now();
  const msgTs = ((now - 30_000) / 1000).toFixed(6);
  const channel = "CKNOWLEDGE";
  const profile = {
    id: channel,
    is_member: true,
    is_archived: false,
    is_private: false,
    is_channel: true,
  };
  await installations.link(
    {
      teamId: team,
      orgId: org,
      botToken: token,
      botUserId: memberId.parse("UCARL"),
      installerUserId: member,
      knowledgeConsent: true,
    },
    now - 60_000,
  );
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const scoped = { workspaceId: team, orgId: org, channelId: channel };
  network.use(
    http.post("https://slack.com/api/:method", ({ params, request }) => {
      expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
      switch (params.method) {
        case "auth.test":
          return HttpResponse.json({
            ok: true,
            team_id: team,
            user_id: "UCARL",
            url: "https://hosted.slack.com",
          });
        case "conversations.list":
          return HttpResponse.json({ ok: true, channels: [profile] });
        case "conversations.info":
          return HttpResponse.json({ ok: true, channel: profile });
        case "conversations.history":
          return HttpResponse.json({ ok: true, messages: [] });
        case "users.info":
          return HttpResponse.json({
            ok: true,
            user: { team_id: team, real_name: "The installer" },
          });
        default:
          return HttpResponse.error();
      }
    }),
    http.post("https://gateway.example.test/v1/account/carl/anthropic/v1/messages", () => {
      modelCalls++;
      return HttpResponse.json({
        id: "msg_hosted_knowledge",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              entities: [
                {
                  key: "atlas",
                  existing_id: null,
                  kind: "project",
                  name: "Atlas",
                  aliases: [],
                  summary: "",
                  slack_user_id: null,
                },
              ],
              facts: [
                {
                  subject: "atlas",
                  predicate: "release",
                  object: null,
                  text: "Atlas launches in January.",
                  valid_from: null,
                  supersedes_fact_id: null,
                  confidence: 0.9,
                  evidence_ts: [msgTs],
                },
              ],
              digest: null,
            }),
          },
        ],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 20 },
      });
    }),
  );
  const runBootstrap = () =>
    worker.scheduled(
      {
        cron: "*/15 * * * *",
        scheduledTime: now,
        noRetry() {
          return undefined;
        },
      },
      env,
    );
  await runBootstrap();
  await workspace.knowledgeCommand({ ...scoped, channelId: "DADMIN" }, member, {
    kind: "mute",
    muted: true,
  });
  await workspace.observeKnowledge({
    workspaceId: team,
    eventId: "EvKNOWLEDGE",
    event: {
      kind: "observed",
      channelId: channel,
      message: {
        ts: msgTs,
        user: member,
        text: "The Atlas launch is planned for the beginning of next year.",
      },
    },
  });
  await runInDurableObject(workspace, (_instance, state) => {
    state.storage.sql.exec("UPDATE knowledge_buffer SET received_at = ?", now - 3 * 3_600_000);
  });
  await workspace.tickKnowledge();
  expect(modelCalls).toBe(0);
  expect((await ledger.entries(org, {})).map(({ kind }) => kind)).toEqual(["topup"]);
  await ledger.append(org, {
    kind: "topup",
    amount: microUsd(150_000),
    idempotencyKey: "knowledge-topup",
    createdAt: now,
  });
  await runInDurableObject(workspace, (_instance, state) => {
    state.storage.sql.exec("UPDATE knowledge_install SET model_after = 0");
  });
  await workspace.tickKnowledge();
  expect(modelCalls).toBe(1);
  const charged = (await ledger.entries(org, {})).filter(({ kind }) => kind !== "topup");
  expect(charged).toEqual([
    expect.objectContaining({ kind: "reserve", memberId: member }),
    expect.objectContaining({ kind: "settle", memberId: member, amount: 242 }),
  ]);
  expect(await workspace.recallKnowledge(scoped, "When does Atlas launch?", member)).toEqual([
    `Atlas launches in January. https://hosted.slack.com/archives/${channel}/p${msgTs.replace(".", "")}`,
  ]);
  expect(
    await workspace.recallKnowledge(
      { ...scoped, orgId: orgId.parse("other-org") },
      "Atlas",
      member,
    ),
  ).toEqual([]);

  // Deleting the installation and purging the DO may be interrupted between the two operations.
  await installations.remove(team);
  expect(await installations.pendingKnowledgeWipes()).toContainEqual(
    expect.objectContaining({ teamId: team, orgId: org }),
  );
  await runBootstrap();
  expect(await installations.pendingKnowledgeWipes()).not.toContainEqual(
    expect.objectContaining({ teamId: team }),
  );
  await runInDurableObject(workspace, (_instance, state) => {
    for (const table of ["install", "buffer", "fact", "fts", "evidence"]) {
      expect(state.storage.sql.exec(`SELECT * FROM knowledge_${table}`).toArray()).toEqual([]);
    }
  });
  expect((await ledger.entries(org, {})).filter(({ kind }) => kind !== "topup")).toEqual(charged);
});

it("refuses MCP connection IDs from a different hosted org", async () => {
  if (!env.DB) return;
  const team = workspaceId.parse("T_MCP_HOSTED");
  const right = orgId.parse("org-mcp-right");
  const wrong = orgId.parse("org-mcp-wrong");
  await seed(team, right);
  network.use(
    http.post("https://slack.com/api/users.info", () =>
      HttpResponse.json({ ok: true, user: { is_owner: true } }),
    ),
  );
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  const actor = { memberId: member, orgId: right };
  const start = await stub.mcpCommand({
    actor,
    channelId: "C_MCP",
    threadTs: "1.1",
    action: { kind: "connect", target: "tavily", private: false },
  });
  expect(start.text).toContain("expires in 15 minutes");
  const listed = await stub.mcpCommand({
    actor,
    channelId: "C_MCP",
    threadTs: "1.1",
    action: { kind: "connections" },
  });
  const id = z
    .string()
    .regex(/^c_[a-z2-7]{8}$/)
    .parse(listed.text.split(" ")[0]);
  const request = {
    taskId: taskId.parse("mcp-hosted"),
    connectionId: id,
    tool: "tavily_search",
    args: {},
  };
  await expect(stub.callMcpTool({ ...request, actor })).resolves.toMatchObject({ code: "pending" });
  await expect(
    stub.callMcpTool({ ...request, actor: { memberId: member, orgId: wrong } }),
  ).resolves.toMatchObject({ code: "not_found" });
});

function analysisModel() {
  const usage = {
    inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 4, text: 4, reasoning: undefined },
  };
  const input = JSON.stringify({
    code: "from carl_report import Report\nReport('Revenue').save('out/revenue.pdf')",
  });
  const steps = [
    [
      { type: "tool-call" as const, toolCallId: "py", toolName: "run_python", input },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        usage,
      },
    ],
    [
      { type: "text-start" as const, id: "text" },
      { type: "text-delta" as const, id: "text", delta: "Revenue rose 12%. Report attached." },
      { type: "text-end" as const, id: "text" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage },
    ],
  ];
  return new FakeLanguageModel({
    doStream: () => {
      const chunks = steps.shift();
      if (!chunks) throw new Error("Unexpected extra model step");
      return Promise.resolve({
        stream: simulateReadableStream({
          chunks: [{ type: "stream-start" as const, warnings: [] }, ...chunks],
        }),
      });
    },
  });
}

it("runs Python in the thread's sandbox, charges its time and uploads the PDF report", async () => {
  const team = workspaceId.parse("T_analysis");
  const org = orgId.parse("analysis-org");
  if (env.DB) await seed(team, org, 100_000);
  const pdf = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
  const sandbox = {
    run: vi.fn<AnalysisSandbox["run"]>().mockResolvedValue({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      truncated: false,
      files: [{ name: "revenue.pdf", bytes: pdf }],
      skipped: [],
    }),
    dispose: vi.fn<AnalysisSandbox["dispose"]>().mockResolvedValue(undefined),
  };
  const sandboxThreads: string[] = [];
  const model = analysisModel();
  const { handlers, ticket, upload, complete } = slackFileUpload();
  network.use(...handlers);

  const eventId = "Ev_analysis";
  const send = await ingest(team, eventId);
  const job = messageJob.parse(send.mock.calls[0]?.[0]);
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "wireTask", {
      value: (async (bindings, teamId) =>
        wireThread(bindings, teamId, {
          models: { resolve: (_workspace, spec) => Promise.resolve({ model, spec }) },
          analysis: (name) => {
            sandboxThreads.push(name);
            return sandbox;
          },
        })) satisfies typeof wireThread,
    });
  });
  await deliver(job, eventId);

  expect(sandboxThreads).toEqual([threadAgentName(job.message)]);
  expect(sandbox.run).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ taskId: eventId, timeoutSec: 60, inputs: [] }),
    expect.any(AbortSignal),
  );
  expect(sandbox.dispose).toHaveBeenCalledOnce();
  expect(ticket.mock.calls[0]?.[0].get("filename")).toBe("revenue.pdf");
  expect(ticket.mock.calls[0]?.[0].get("length")).toBe(String(pdf.byteLength));
  expect(upload).toHaveBeenCalledExactlyOnceWith(pdf, "application/pdf");
  expect(complete.mock.calls[0]?.[0].get("thread_ts")).toBe(ts);
  const stop = requests.find(({ method }) => method === "chat.stopStream");
  expect(stop?.body.get("markdown_text")).toBe("Revenue rose 12%. Report attached.");
  if (env.DB) {
    const sandboxEntries = (await ledger.entries(org, {})).filter(
      (entry) => "spendKind" in entry && entry.spendKind === "sandbox",
    );
    expect(sandboxEntries.map(({ kind }) => kind)).toEqual(["reserve", "settle"]);
    expect(sandboxEntries[0]).toMatchObject({ taskId: eventId, memberId: member });
  }
});

it("restarts the sandbox container when a command needs the other network mode", async () => {
  if (!env.CODE_SANDBOX) throw new Error("Expected the sandbox binding");
  const stub = env.CODE_SANDBOX.getByName("network-mode");
  await runInDurableObject(stub, async (sandbox, state) => {
    const container = {
      running: false,
      images: { coding: "carl-coding" },
      start: vi.fn((options: { enableInternet: boolean }) => {
        container.running = true;
        return options;
      }),
      destroy: vi.fn(() => {
        container.running = false;
        return Promise.resolve();
      }),
      setInactivityTimeout: vi.fn(() => Promise.resolve()),
    };
    Object.defineProperty(sandbox, "container", { get: () => container });

    await sandbox.start({ internet: false });
    await sandbox.start({ internet: false });
    expect(container.start).toHaveBeenCalledOnce();
    expect(container.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableInternet: false }),
    );
    expect(await state.storage.get("internet")).toBe(false);

    // Coding commands default to internet access, so the offline container is replaced.
    await sandbox.start();
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(container.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableInternet: true }),
    );
    expect(await state.storage.get("internet")).toBe(true);
  });
});

const planMessageText =
  "Carl needs an active plan before it can take new tasks. Start the plan at https://carl.example.test/app/billing";

hostedIt.each([
  ["has no plan yet", undefined],
  ["has a cancelled plan", "canceled" as const],
])(
  "refuses a task privately when the workspace %s, and keeps its credits",
  async (_name, status) => {
    const team = workspaceId.parse(`T_no_plan_${status ?? "none"}`);
    const org = orgId.parse(`no-plan-${status ?? "none"}`);
    await seed(team, org, 7_000, false, launchAt + 1);
    if (status) await seedActivePlan(hostedDb(), org, status);
    const before = await ledger.entries(org, {});

    await mention(team, `Ev_no_plan_${status ?? "none"}`);
    expect(modelCalls).toBe(0);
    const methods = requests.map(({ method }) => method);
    expect(methods).not.toContain("chat.startStream");
    const sent = requests.filter(({ method }) => method.startsWith("chat.post"));
    // The reason goes to the member (a DM, or an ephemeral note when no DM can open).
    const reason = sent.find(({ body }) => body.get("text") === planMessageText);
    expect(reason?.method).toBe("chat.postEphemeral");
    expect(reason?.body.get("user")).toBe(member);
    expect(await ledger.entries(org, {})).toEqual(before);
    expect(await ledger.balance(org)).toBe(7_000);
  },
);

hostedIt("refuses a charge mid-task when the plan ended, with the same plain reason", async () => {
  const team = workspaceId.parse("T_plan_ends");
  const org = orgId.parse("plan-ends");
  await seed(team, org);
  const { deps } = await wireThread(env, team);
  await hostedDb()
    .prepare("UPDATE subscriptions SET status = 'canceled' WHERE org_id = ?")
    .bind(org)
    .run();
  const request = {
    workspaceId: team,
    memberId: member,
    taskId: taskId.parse("plan-ends-task"),
    kind: "model" as const,
    maxCost: microUsd(10),
  };
  await expect(deps.billing.reserve(request)).rejects.toThrow("The workspace has no active plan");
  expect(await ledger.balance(org)).toBe(initialBalance);
  // A plan that is only past due keeps working while Stripe retries the card.
  await hostedDb()
    .prepare("UPDATE subscriptions SET status = 'past_due' WHERE org_id = ?")
    .bind(org)
    .run();
  await expect(deps.billing.reserve(request)).resolves.toBeDefined();
});

const ownKey = `sk-ant-${"u".repeat(30)}`;
let ownCalls = 0;

function useOwnKeyEndpoint() {
  ownCalls = 0;
  network.use(
    http.post("https://api.anthropic.com/v1/messages", ({ request }) => {
      ownCalls++;
      expect(request.headers.get("x-api-key")).toBe(ownKey);
      return modelResponse();
    }),
  );
}

hostedIt("runs on the workspace's own key at zero cost and says so in the receipt", async () => {
  const team = workspaceId.parse("T_own_key");
  const org = orgId.parse("own-key");
  await seed(team, org);
  useOwnKeyEndpoint();
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const set = (mode: "credits" | "own") =>
    workspace.setAiMode({ workspaceId: team, setBy: member, mode });

  // Own-key mode needs a saved key first, or nothing could run.
  expect(await set("own")).toEqual({ kind: "no_key" });
  const input = { provider: "anthropic" as const, key: ownKey };
  expect(await workspace.saveModelKey({ workspaceId: team, setBy: member, input })).toBe(true);
  expect(await set("own")).toEqual({ kind: "saved" });

  const home = await workspace.homeState({ workspaceId: team, memberId: member });
  expect(home.aiMode?.mode).toBe("own");
  expect(home.model.source).toBe("default");
  // The everyday model, not the priciest one the key can run.
  expect(home.model.current).toEqual({ provider: "anthropic", id: "claude-sonnet-5-5" });
  expect(home.model.options.every(({ provider }) => provider === "anthropic")).toBe(true);
  const thread = await workspace.threadModel(team);
  expect(thread).toMatchObject({ keys: { anthropic: ownKey }, ownKey: true });

  await mention(team, "Ev_own_key");
  // Carl's gateway and key were never touched.
  expect(modelCalls).toBe(0);
  expect(ownCalls).toBe(1);
  const rows = (await ledger.entries(org, {})).filter(({ kind }) => kind !== "topup");
  expect(rows).toMatchObject([
    { kind: "reserve", spendKind: "model", amount: 0 },
    { kind: "settle", spendKind: "model", amount: 0 },
  ]);
  expect(await ledger.balance(org)).toBe(initialBalance);
  expect(requests.at(-1)?.body.get("text")).toBe(
    [
      "*Receipt for this task.* Only you can see this.",
      "Models used: anthropic:claude-sonnet-5-5",
      "Model: your key",
      "Tokens: 9 in, 4 out",
      "*Total: $0.00*",
    ].join("\n"),
  );
  const after = await workspace.homeState({ workspaceId: team, memberId: member });
  expect(after.receipts).toMatchObject([{ ownKey: true, total: 0 }]);

  // Switching back puts the next task on Carl's AI and credits again.
  expect(await set("credits")).toEqual({ kind: "saved" });
  expect(await workspace.threadModel(team)).toMatchObject({
    model: undefined,
    keys: {},
    ownKey: false,
  });
  const later = { ...slackMention.event, ts: "1700000099.000100" };
  const send = await ingest(team, "Ev_own_key_back", later);
  await deliver(messageJob.parse(send.mock.calls[0]?.[0]), "Ev_own_key_back");
  expect(modelCalls).toBe(1);
  expect(ownCalls).toBe(1);
  // Switching back also grants the cycle's credits, which the own-key renewal skipped.
  expect(await ledger.balance(org)).toBe(initialBalance - 64 + usd(39));
});

hostedIt(
  "keeps Carl's keys out of a workspace on its own key, even for a model it has no key for",
  async () => {
    const team = workspaceId.parse("T_own_key_only");
    const org = orgId.parse("own-key-only");
    await seed(team, org);
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    await workspace.saveModelKey({
      workspaceId: team,
      setBy: member,
      input: { provider: "openai", key: `sk-${"o".repeat(30)}` },
    });
    await workspace.setAiMode({ workspaceId: team, setBy: member, mode: "own" });
    const state = await workspace.homeState({ workspaceId: team, memberId: member });
    // Only the provider the workspace brought a key for can be chosen.
    expect(state.model.options.length).toBeGreaterThan(0);
    expect(state.model.options.every(({ provider }) => provider === "openai")).toBe(true);
    expect(state.model.current.provider).toBe("openai");
    expect(
      await workspace.setDefaultModel({
        workspaceId: team,
        setBy: member,
        value: "anthropic:claude-haiku-5-5",
      }),
    ).toBe(false);
  },
);

hostedIt(
  "tells the member privately when the workspace is on its own key but none is saved",
  async () => {
    const team = workspaceId.parse("T_own_no_key");
    const org = orgId.parse("own-no-key");
    await seed(team, org);
    await hostedDb()
      .prepare(
        "INSERT INTO workspace_ai_settings (team_id, org_id, own_key, set_by, updated_at) VALUES (?, ?, 1, ?, 0)",
      )
      .bind(team, org, member)
      .run();
    const before = await ledger.entries(org, {});
    ownCalls = 0;
    await mention(team, "Ev_own_no_key");
    expect(modelCalls).toBe(0);
    expect(ownCalls).toBe(0);
    const reason = requests.find(({ body }) => {
      const text = body.get("text");
      return (
        typeof text === "string" && text.startsWith("This workspace is set to use its own AI key")
      );
    });
    expect(reason?.method).toBe("chat.postEphemeral");
    expect(await ledger.entries(org, {})).toEqual(before);
  },
);

hostedIt("caps a workspace on its own key at a day's coding jobs", async () => {
  const team = workspaceId.parse("T_own_cap");
  const org = orgId.parse("own-cap");
  await seed(team, org, 0);
  await new HostedAccess(hostedDb()).setOwnKey(org, team, true, member, 0);
  const { deps } = await wireThread(env, team);
  const job = (id: string) => ({
    workspaceId: team,
    memberId: member,
    taskId: taskId.parse(id),
    kind: "sandbox" as const,
    maxCost: microUsd(9_000),
  });
  // Free server time works with no credits at all, up to the cap.
  for (let index = 0; index < 50; index++) {
    const held = await deps.billing.reserve(job(`cap-${String(index)}`));
    expect(held.request.maxCost).toBe(0);
    await deps.billing.release(held.id);
  }
  await expect(deps.billing.reserve(job("cap-over"))).rejects.toThrow(
    "Daily limit of 50 coding jobs reached",
  );
  expect(await ledger.balance(org)).toBe(0);
});

const geminiKey = `AIza${"g".repeat(35)}`;

/** Key checks list models, a free call; these answer them without the network. */
function useKeyChecks() {
  const checked: string[] = [];
  network.use(
    http.get("https://generativelanguage.googleapis.com/v1beta/models", ({ request }) => {
      checked.push("google");
      return request.headers.get("x-goog-api-key") === geminiKey
        ? HttpResponse.json({ models: [] })
        : HttpResponse.json({ error: { status: "INVALID_ARGUMENT" } }, { status: 400 });
    }),
    http.get("https://api.anthropic.com/v1/models", ({ request }) => {
      checked.push("anthropic");
      return request.headers.get("x-api-key") === ownKey
        ? HttpResponse.json({ data: [] })
        : HttpResponse.json({ type: "error" }, { status: 401 });
    }),
  );
  return checked;
}

function keySubmission(metadata: string, key: string, provider?: string) {
  return {
    type: "view_submission",
    view: {
      callback_id: "home:key:submit",
      private_metadata: metadata,
      state: {
        values: {
          key: { key: { type: "plain_text_input", value: key } },
          ...(provider && {
            provider: { provider: { type: "static_select", selected_option: { value: provider } } },
          }),
        },
      },
    },
  };
}

hostedIt(
  "opens the add-key step when an admin picks their own key with none saved, then switches",
  async () => {
    const team = workspaceId.parse("T_ai_mode_ui");
    const org = orgId.parse("ai-mode-ui");
    await seed(team, org);
    const checked = useKeyChecks();
    const switchTo = (mode: string, user = member) =>
      interact(team, {
        type: "block_actions",
        trigger_id: "1.2.trigger",
        user: { id: user },
        actions: [{ action_id: "home:ai-mode:select", selected_option: { value: mode } }],
        view: { type: "home" },
      });
    expect((await switchTo("own")).status).toBe(200);
    const opened = requests.find(({ method }) => method === "views.open")?.body.get("view");
    expect(JSON.parse(typeof opened === "string" ? opened : "{}")).toMatchObject({
      title: { text: "Add a key" },
      private_metadata: "|own",
    });
    const access = new HostedAccess(hostedDb());
    expect(await access.ownKey(org, team)).toBe(false);

    // A typo is caught by the provider before anything is saved or switched.
    const typo = await interact(
      team,
      keySubmission("|own", `sk-ant-${"x".repeat(30)}`, "anthropic"),
    );
    expect(await typo.json()).toEqual({
      response_action: "errors",
      errors: {
        key: "That key didn't work. Check it in the Anthropic console and paste it again.",
      },
    });
    expect(await access.ownKey(org, team)).toBe(false);

    // A working key saves and switches in one step.
    const saved = await interact(team, keySubmission("|own", ownKey, "anthropic"));
    expect(await saved.text()).toBe("");
    expect(checked).toEqual(["anthropic", "anthropic"]);
    expect(await access.ownKey(org, team)).toBe(true);

    // A member who is not an admin changes nothing.
    expect((await switchTo("credits", memberId.parse("U_plain"))).status).toBe(200);
    expect(await access.ownKey(org, team)).toBe(true);
    expect((await switchTo("credits")).status).toBe(200);
    expect(await access.ownKey(org, team)).toBe(false);
    // On Carl's AI a newly saved key does nothing yet, so Carl asks whether to switch to it.
    const replaced = await interact(team, keySubmission("anthropic", ownKey));
    expect(await replaced.json()).toMatchObject({
      response_action: "update",
      view: { callback_id: "home:switch-own:submit", submit: { text: "Switch to my key" } },
    });
    expect(await access.ownKey(org, team)).toBe(false);
    const confirmed = await interact(team, {
      type: "view_submission",
      view: { callback_id: "home:switch-own:submit", private_metadata: "", state: { values: {} } },
    });
    expect(await confirmed.text()).toBe("");
    expect(await access.ownKey(org, team)).toBe(true);
    // On its own key a replaced key is used at once: no question.
    const onOwn = await interact(team, keySubmission("anthropic", ownKey));
    expect(await onOwn.text()).toBe("");
    expect((await switchTo("credits")).status).toBe(200);
    expect(await access.ownKey(org, team)).toBe(false);
    // With a key saved, the switch just works.
    expect((await switchTo("own")).status).toBe(200);
    expect(await access.ownKey(org, team)).toBe(true);
  },
);

function useGeminiEndpoint() {
  let calls = 0;
  network.use(
    http.post(
      /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-4-carbon:/,
      ({ request }) => {
        calls++;
        expect(request.headers.get("x-goog-api-key")).toBe(geminiKey);
        const chunk = {
          candidates: [
            { content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" },
          ],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2, totalTokenCount: 11 },
        };
        if (request.url.includes("streamGenerateContent")) {
          return new HttpResponse(`data: ${JSON.stringify(chunk)}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return HttpResponse.json(chunk);
      },
    ),
  );
  return () => calls;
}

hostedIt(
  "runs a Gemini key end to end: checked, saved, offered, used and receipted at $0",
  async () => {
    const team = workspaceId.parse("T_gemini_key");
    const org = orgId.parse("gemini-key");
    await seed(team, org);
    const checked = useKeyChecks();
    const geminiCalls = useGeminiEndpoint();

    const wrong = await interact(team, keySubmission("google", `AIza${"x".repeat(35)}`));
    expect(await wrong.json()).toEqual({
      response_action: "errors",
      errors: { key: "That key didn't work. Check it in the Google AI Studio and paste it again." },
    });
    expect((await interact(team, keySubmission("google|own", geminiKey))).status).toBe(200);
    expect(checked).toEqual(["google", "google"]);

    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    const home = await workspace.homeState({ workspaceId: team, memberId: member });
    expect(home.aiMode?.mode).toBe("own");
    expect(home.modelKeys?.providers).toContainEqual({ provider: "google", status: "stored" });
    expect(home.model.options.length).toBeGreaterThan(0);
    expect(home.model.options.every(({ provider }) => provider === "google")).toBe(true);
    expect(home.model.options.some(({ price }) => price !== undefined)).toBe(false);
    expect(
      await workspace.setDefaultModel({
        workspaceId: team,
        setBy: member,
        value: "google:gemini-4-carbon",
      }),
    ).toBe(true);
    expect(await workspace.threadModel(team)).toMatchObject({
      model: { provider: "google", id: "gemini-4-carbon" },
      keys: { google: geminiKey },
      ownKey: true,
    });

    await mention(team, "Ev_gemini_key");
    expect(modelCalls).toBe(0);
    expect(geminiCalls()).toBeGreaterThan(0);
    expect(requests.at(-1)?.body.get("text")).toBe(
      [
        "*Receipt for this task.* Only you can see this.",
        "Models used: google:gemini-4-carbon",
        "Model: your key",
        "Tokens: 9 in, 2 out",
        "*Total: $0.00*",
      ].join("\n"),
    );

    // On its own key the last key stays, so credits are never spent without an admin choosing it.
    const remove = () =>
      interact(team, {
        type: "block_actions",
        trigger_id: "1.2.trigger",
        actions: [{ action_id: "home:key:remove", value: "google" }],
        view: { type: "home" },
      });
    expect((await remove()).status).toBe(200);
    const kept = await workspace.homeState({ workspaceId: team, memberId: member });
    expect(kept.aiMode?.mode).toBe("own");
    expect(kept.modelKeys?.providers).toContainEqual({ provider: "google", status: "stored" });

    // After switching to Carl's AI, the key can go.
    await workspace.setAiMode({ workspaceId: team, setBy: member, mode: "credits" });
    expect((await remove()).status).toBe(200);
    const after = await workspace.homeState({ workspaceId: team, memberId: member });
    expect(after.aiMode?.mode).toBe("credits");
    expect(after.modelKeys?.providers.every(({ status }) => status === "unset")).toBe(true);
    expect(await workspace.threadModel(team)).toMatchObject({
      model: undefined,
      keys: {},
      ownKey: false,
    });
  },
);

function textOf(body: FormData) {
  const text = body.get("text");
  return typeof text === "string" ? text : "";
}

hostedIt(
  "lets a workspace installed before the plan launched keep working, and tells admins weekly",
  async () => {
    const team = workspaceId.parse("T_grace");
    const org = orgId.parse("grace");
    await seed(team, org, initialBalance, false, 0);
    // Admins are told by DM, so let a DM open for this test.
    dmOpens = true;

    await mention(team, "Ev_grace_1");
    expect(modelCalls).toBe(1);
    const nudges = () =>
      requests.filter(
        ({ method, body }) =>
          method === "chat.postMessage" && textOf(body).startsWith("Carl now runs on a plan."),
      );
    await vi.waitFor(() => {
      expect(nudges()).toHaveLength(1);
    });
    expect(textOf(nudges().at(0)?.body ?? new FormData())).toContain(
      "Start the plan at https://carl.example.test/app/billing",
    );
    expect(nudges()[0]?.body.get("channel")).toBeDefined();

    // A second task the same week sends no second note.
    const later = { ...slackMention.event, ts: "1700000199.000100" };
    const send = await ingest(team, "Ev_grace_2", later);
    await deliver(messageJob.parse(send.mock.calls[0]?.[0]), "Ev_grace_2");
    expect(modelCalls).toBe(2);
    expect(nudges()).toHaveLength(1);
  },
);

hostedIt("applies no grace to a workspace installed after the launch", async () => {
  const team = workspaceId.parse("T_no_grace");
  const org = orgId.parse("no-grace");
  await seed(team, org, initialBalance, false, launchAt + 1);
  await mention(team, "Ev_no_grace");
  expect(modelCalls).toBe(0);
  expect(requests.some(({ body }) => textOf(body).startsWith("Carl now runs"))).toBe(false);
});

hostedIt(
  "charges a task by the mode it started in, however the switch moves mid-task",
  async () => {
    const team = workspaceId.parse("T_mode_snapshot");
    const org = orgId.parse("mode-snapshot");
    await seed(team, org);
    const access = new HostedAccess(hostedDb());
    const hold = (name: string) => ({
      workspaceId: team,
      memberId: member,
      taskId: taskId.parse(name),
      kind: "model" as const,
      maxCost: microUsd(1_000),
    });

    // Started on Carl's credits, then an admin flips to own key: Carl's keys are still in use, so
    // every later call is still charged.
    const credits = await wireThread(env, team);
    await expect(credits.deps.billing.reserve(hold("snap-credits-1"))).resolves.toMatchObject({
      request: { maxCost: 1_100 },
    });
    await access.setOwnKey(org, team, true, member, Date.now());
    await expect(credits.deps.billing.reserve(hold("snap-credits-1"))).resolves.toMatchObject({
      request: { maxCost: 1_100 },
    });

    // Started on the workspace's own key, then flipped back: its key is still in use, so nothing
    // is charged on top of it.
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    await workspace.saveModelKey({
      workspaceId: team,
      setBy: member,
      input: { provider: "anthropic", key: `sk-ant-${"s".repeat(30)}` },
    });
    const own = await wireThread(env, team);
    await access.setOwnKey(org, team, false, member, Date.now());
    await expect(own.deps.billing.reserve(hold("snap-own-1"))).resolves.toMatchObject({
      request: { maxCost: 0 },
    });
    // A task that starts now is on credits again.
    const later = await wireThread(env, team);
    await expect(later.deps.billing.reserve(hold("snap-later"))).resolves.toMatchObject({
      request: { maxCost: 1_100 },
    });
  },
);

hostedIt(
  "charges coding server time from credits on own key until the plan is paid up",
  async () => {
    const team = workspaceId.parse("T_own_unpaid");
    const org = orgId.parse("own-unpaid");
    await seed(team, org, 5_000, false, 0);
    await new HostedAccess(hostedDb()).setOwnKey(org, team, true, member, 0);
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    await workspace.saveModelKey({
      workspaceId: team,
      setBy: member,
      input: { provider: "anthropic", key: `sk-ant-${"p".repeat(30)}` },
    });
    const { deps } = await wireThread(env, team);
    const job = (name: string) => ({
      workspaceId: team,
      memberId: member,
      taskId: taskId.parse(name),
      kind: "sandbox" as const,
      maxCost: microUsd(1_000),
    });
    // No plan yet (grace): server time is paid from credits, like model calls on credits.
    await expect(deps.billing.reserve(job("unpaid-grace"))).resolves.toMatchObject({
      request: { maxCost: 1_100 },
    });
    // Once the plan is paid, it is free again.
    await seedActivePlan(hostedDb(), org);
    await expect(deps.billing.reserve(job("paid"))).resolves.toMatchObject({
      request: { maxCost: 0 },
    });
    // A payment that is being retried is not paid up.
    await hostedDb()
      .prepare("UPDATE subscriptions SET status = 'past_due' WHERE org_id = ?")
      .bind(org)
      .run();
    await expect(deps.billing.reserve(job("past-due"))).resolves.toMatchObject({
      request: { maxCost: 1_100 },
    });
  },
);
