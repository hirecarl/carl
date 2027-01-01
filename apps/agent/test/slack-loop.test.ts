import { memberId, microUsd, taskId, workspaceId } from "@carl/core";
import type { ModelKeyProvider, WorkspaceId } from "@carl/core";
import { PRICE_TABLE_VERSION } from "@carl/metering";
import { SlackChatPlatform } from "@carl/slack";
import {
  FakeLanguageModel,
  signSlackRequest,
  slackMention,
  slackUrlVerification,
} from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { APICallError, simulateReadableStream } from "ai";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { ThreadAgent } from "../src/index.js";
import { messageJob, threadAgentName } from "../src/job.js";
import type { MessageJob } from "../src/job.js";
import { wireThread } from "../src/wiring/thread.js";

const root = "https://carl.example.test";
const signingSecret = "fixture-signing-secret";
const member = memberId.parse(slackMention.event.user);
const network = setupNetwork();
const requests: { method: string; body: URLSearchParams }[] = [];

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
  requests.length = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      if (request.headers.get("authorization") !== "Bearer fixture-slack-bot") {
        throw new Error("Expected the fixture bot token");
      }
      const { method } = params;
      // Carl's own identity lookup is not part of what these tests count.
      if (method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl" });
      const body = new URLSearchParams();
      for (const [key, value] of await request.formData()) {
        if (typeof value !== "string") throw new Error("Expected a Slack form field");
        body.append(key, value);
      }
      if (method === "chat.getPermalink")
        return HttpResponse.json({
          ok: true,
          permalink: "https://example.slack.com/archives/thread",
        });
      requests.push({ method, body });
      if (method === "conversations.history") {
        return HttpResponse.json({
          ok: true,
          messages: [
            { ts: "1699999999.000001", text: "Previous channel message", user: "U_member" },
          ],
        });
      }
      if (method === "conversations.replies") {
        const { ts, text, user } = slackMention.event;
        return HttpResponse.json({ ok: true, messages: [{ ts, text, user }] });
      }
      if (method === "chat.startStream" || method === "chat.postMessage") {
        return HttpResponse.json({ ok: true, ts: "1700000000.000002" });
      }
      if (method === "users.info") {
        return HttpResponse.json({ ok: true, user: { id: body.get("user") } });
      }
      if (method === "users.list") {
        return HttpResponse.json({ ok: true, members: [{ id: "U_admin", is_admin: true }] });
      }
      if (method === "conversations.open") {
        return HttpResponse.json({ ok: true, channel: { id: "D_admin" } });
      }
      if (
        [
          "assistant.threads.setStatus",
          "assistant.threads.setSuggestedPrompts",
          "chat.appendStream",
          "chat.stopStream",
          "views.publish",
        ].includes(method)
      ) {
        return HttpResponse.json({ ok: true });
      }
      throw new Error("Unexpected Slack API method");
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

async function signedRequest(
  payload: object | string,
  options: { secret?: string; retry?: number; path?: string } = {},
) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1_000);
  const headers = await signSlackRequest(body, options.secret ?? signingSecret, timestamp);
  if (typeof payload === "string") {
    headers.set("content-type", "application/x-www-form-urlencoded");
  }
  if (options.retry) {
    headers.set("x-slack-retry-num", String(options.retry));
    headers.set("x-slack-retry-reason", "http_timeout");
  }
  return new Request(root + (options.path ?? "/slack/events"), { method: "POST", body, headers });
}

function ingress(context = createExecutionContext()) {
  const send = vi.fn<Queue["send"]>().mockResolvedValue({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  });
  const sendBatch = vi.fn<Queue["sendBatch"]>();
  const bindings = { ...env, CARL_JOBS: { send, sendBatch } };
  return {
    send,
    sendBatch,
    fetch: (request: Request) => worker.fetch(request, bindings, context),
  };
}

function mention(team: string, eventId: string) {
  return { ...slackMention, team_id: team, event_id: eventId };
}

async function ingest(team: string, eventId: string, retry?: number) {
  const { fetch, send } = ingress();
  const payload = mention(team, eventId);
  const response = await fetch(await signedRequest(payload, retry === undefined ? {} : { retry }));
  expect(response.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  return messageJob.parse(send.mock.calls[0]?.[0]);
}

async function deliver(body: MessageJob | string, attempt = 1, deliveryId = "delivery-1") {
  const result = await queueDelivery(body, attempt, deliveryId);
  expect(result.explicitAcks).toEqual([deliveryId]);
  expect(result.retryMessages).toEqual([]);
}

async function queueDelivery(
  body: MessageJob | string,
  attempt: number,
  deliveryId = "delivery-1",
) {
  const batch = createMessageBatch("carl-jobs", [
    { id: deliveryId, timestamp: Date.now(), attempts: attempt, body },
  ]);
  const context = createExecutionContext();
  await worker.queue(batch, env, context);
  return getQueueResult(batch, context);
}

function fakeModel(fail: boolean) {
  return new FakeLanguageModel({
    doStream: () => {
      if (fail) return Promise.reject(new Error("Fixture provider failed"));
      return Promise.resolve({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "text" },
            { type: "text-delta", id: "text", delta: "a".repeat(2_000) },
            { type: "text-delta", id: "text", delta: " two" },
            { type: "text-delta", id: "text", delta: " three" },
            { type: "text-end", id: "text" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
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

async function observeThread(
  job: MessageJob,
  options: {
    fail?: boolean;
    openRouterModel?: string;
    model?: FakeLanguageModel;
    withoutMcp?: boolean;
  } = {},
) {
  const stub = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  const model = options.model ?? fakeModel(options.fail ?? false);
  const models: ModelKeyProvider = {
    resolve: (_workspace, spec) => Promise.resolve({ model, spec }),
  };
  let runs = 0;
  await runInDurableObject(stub, (agent) => {
    Object.defineProperty(agent, "wireTask", {
      value: ((bindings, workspace) => {
        runs++;
        const config = options.openRouterModel
          ? {
              ...bindings,
              MODEL_PROVIDER: "openrouter",
              MODEL_ID: options.openRouterModel,
              OPENROUTER_API_KEY: "fixture-router-key",
            }
          : bindings;
        return wireThread(
          options.withoutMcp ? { ...config, CARL_AGENT_URL: "" } : config,
          workspace,
          { models },
        );
      }) satisfies typeof wireThread,
    });
  });
  return { requests, model, runs: () => runs };
}

async function activityRows(team: WorkspaceId) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  return runInDurableObject(stub, (_agent, { storage }) =>
    storage.sql.exec("SELECT * FROM activity").toArray(),
  );
}

async function expectActivity(job: MessageJob, status: string) {
  return vi.waitFor(async () => {
    const rows = await activityRows(job.message.workspaceId);
    expect(rows).toMatchObject([{ task_id: job.eventId, kind: "message", status }]);
    return rows;
  });
}

it("falls back to a plain reply when MCP selection throws", async () => {
  const job = await ingest("T_MCP_FALLBACK", "Ev_regular");
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  const model = fakeModel(false);
  const tools = vi.fn().mockRejectedValue(new Error("Selection fixture failed"));
  const warn = vi.fn();
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "wireTask", {
      value: (async (bindings, workspace) => {
        const wiring = await wireThread(bindings, workspace, {
          models: { resolve: (_team, spec) => Promise.resolve({ model, spec }) },
        });
        if (!wiring.mcp) throw new Error("Expected MCP to be configured");
        return {
          ...wiring,
          mcp: { ...wiring.mcp, tools },
          deps: { ...wiring.deps, logger: { ...wiring.deps.logger, warn } },
        };
      }) satisfies typeof wireThread,
    });
  });
  await thread.run({
    ...job,
    message: { ...job.message, text: "connect me with the billing owner" },
  });
  expect(tools).toHaveBeenCalledOnce();
  expect(model.doStreamCalls).toHaveLength(1);
  const eventId = "Ev_mcp_error";
  await thread.run({
    ...job,
    eventId,
    message: {
      ...job.message,
      eventId,
      messageTs: "1700000000.000009",
      text: "Find my Linear issues",
    },
  });
  expect(tools).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledWith(
    "mcp.selection.failed",
    expect.objectContaining({ taskId: eventId }),
  );
  expect(model.doStreamCalls).toHaveLength(2);
});

async function inspectLedger(team: WorkspaceId) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  return runInDurableObject(stub, (_agent, state) => {
    const rows = state.storage.sql
      .exec<{
        kind: "reserve" | "settle" | "release";
        member_id: string;
        task_id: string;
        reservation_id: string;
        price_table_version: string;
        model_spec: string | null;
        idempotency_key: string;
        amount_micro_usd: number;
      }>("SELECT * FROM ledger_entries ORDER BY rowid")
      .toArray();
    const total = state.storage.sql
      .exec<{ amount: number }>(
        "SELECT COALESCE(SUM(amount_micro_usd), 0) AS amount FROM ledger_entries WHERE kind = 'settle'",
      )
      .one().amount;
    return { rows, total };
  });
}

it("returns the challenge for signed URL verification", async () => {
  const { fetch, send } = ingress();
  const response = await fetch(await signedRequest(slackUrlVerification));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(slackUrlVerification.challenge);
  expect(send).not.toHaveBeenCalled();
});

it("rejects a bad signature and tells Slack to stop retrying", async () => {
  const { fetch, send } = ingress();
  const response = await fetch(await signedRequest(slackMention, { secret: "wrong-fixture" }));
  expect(response.status).toBe(401);
  expect(response.headers.get("x-slack-no-retry")).toBe("1");
  expect(send).not.toHaveBeenCalled();
});

it("enqueues exactly one normalized job for a signed app mention", async () => {
  const job = await ingest("T_ingress", "Ev_ingress");
  expect(job).toEqual({
    kind: "message",
    eventId: "Ev_ingress",
    retryNum: 0,
    message: {
      workspaceId: "T_ingress",
      channelId: slackMention.event.channel,
      threadTs: slackMention.event.ts,
      messageTs: slackMention.event.ts,
      userId: member,
      eventId: "Ev_ingress",
      text: slackMention.event.text,
      trigger: "mention",
    },
  });
});

it("queues the public mention and its observation together", async () => {
  const { fetch, send, sendBatch } = ingress();
  const payload = {
    ...slackMention,
    event: {
      ...slackMention.event,
      channel: "CCHANNEL",
      channel_type: "channel",
    },
  };
  expect((await fetch(await signedRequest(payload))).status).toBe(200);
  expect(send).not.toHaveBeenCalled();
  expect(sendBatch).toHaveBeenCalledOnce();
  expect(sendBatch.mock.calls[0]?.[0]).toMatchObject([
    { body: { kind: "message", eventId: payload.event_id } },
    {
      body: {
        kind: "knowledge",
        eventId: payload.event_id,
        event: { kind: "observed", channelId: payload.event.channel },
      },
    },
  ]);
});

it("acknowledges ignored events without enqueueing them", async () => {
  const { fetch, send } = ingress();
  for (const type of ["reaction_added", "app_uninstalled", "tokens_revoked"]) {
    const response = await fetch(await signedRequest({ ...slackMention, event: { type } }));
    expect(response.status).toBe(200);
  }
  expect(send).not.toHaveBeenCalled();
});

it("publishes the mascot in App Home for the member who opened it", async () => {
  const context = createExecutionContext();
  const { fetch, send } = ingress(context);
  const payload = {
    ...slackMention,
    event: { type: "app_home_opened", tab: "home", user: member },
  };
  const request = await signedRequest(payload);
  const forwardedUrl = new URL(request.url);
  forwardedUrl.protocol = "http:";
  expect((await fetch(new Request(forwardedUrl, request))).status).toBe(200);
  await waitOnExecutionContext(context);

  expect(send).not.toHaveBeenCalled();
  // App Home and the pending welcome check admin status independently, and Home checks for guests.
  expect(requests.map(({ method }) => method).sort()).toEqual([
    "users.info",
    "users.info",
    "users.info",
    "views.publish",
  ]);
  const body = requests.find(({ method }) => method === "views.publish")?.body;
  expect(body?.get("user_id")).toBe(member);
  const view = JSON.parse(body?.get("view") ?? "null") as { type: string; blocks: unknown[] };
  expect(view.type).toBe("home");
  // The intro leads; the settings sections follow it.
  expect(view.blocks.slice(0, 4)).toMatchObject([
    { type: "header", text: { text: "Hey, I’m Carl" } },
    {
      type: "section",
      accessory: {
        type: "image",
        image_url: `${root}/brand/carl.png`,
        alt_text: "Portrait of Carl",
      },
    },
    { type: "section" },
    { type: "context" },
  ]);
  const homeText = body?.get("view") ?? "";
  expect(homeText).toContain("*DM me*");
  expect(homeText).toContain("public channels an admin picks");

  const messagesPayload = {
    ...payload,
    event: { ...payload.event, tab: "messages", channel: "D0HOME" },
  };
  expect((await fetch(await signedRequest(messagesPayload))).status).toBe(200);
  await waitOnExecutionContext(context);
  expect(requests.map(({ method }) => method).sort()).toEqual([
    "assistant.threads.setSuggestedPrompts",
    "users.info",
    "users.info",
    "users.info",
    "users.info",
    "views.publish",
  ]);
});

function agentEvent(team: string, event: Record<string, unknown>) {
  return { ...slackMention, team_id: team, event_id: `Ev_${String(event.type)}`, event };
}

async function sendEvent(team: string, event: Record<string, unknown>) {
  const context = createExecutionContext();
  const { fetch, send } = ingress(context);
  const response = await fetch(await signedRequest(agentEvent(team, event)));
  expect(response.status).toBe(200);
  await waitOnExecutionContext(context);
  expect(send).not.toHaveBeenCalled();
}

function viewing(channel: string) {
  return { entities: [{ type: "slack#/types/channel_id", value: channel }] };
}

it("throttles suggested prompts per member unless the viewed channel changes", async () => {
  const team = "T_prompts";
  const opened = { type: "app_home_opened", tab: "messages", channel: "D0PROMPTS", user: member };
  const promptCalls = () =>
    requests.filter(({ method }) => method === "assistant.threads.setSuggestedPrompts");

  await sendEvent(team, opened);
  await sendEvent(team, opened);
  expect(promptCalls()).toHaveLength(1);
  expect(promptCalls()[0]?.body.get("channel_id")).toBe("D0PROMPTS");
  expect(promptCalls()[0]?.body.has("thread_ts")).toBe(false);
  expect(promptCalls()[0]?.body.get("prompts")).toContain("the channel I'm viewing");

  // A new viewed channel earns channel-specific prompts right away, once.
  await sendEvent(team, { type: "app_context_changed", user: member, context: viewing("C0ROOM") });
  await sendEvent(team, opened);
  await sendEvent(team, opened);
  expect(promptCalls()).toHaveLength(2);
  expect(promptCalls()[1]?.body.get("prompts")).toContain("<#C0ROOM>");

  // Another member gets their own prompts, without the first member's channel.
  await sendEvent(team, { ...opened, user: "U_other", channel: "D0OTHER" });
  expect(promptCalls()).toHaveLength(3);
  expect(promptCalls()[2]?.body.get("prompts")).not.toContain("C0ROOM");

  // Ten minutes later the same member is refreshed.
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse(team));
  await runInDurableObject(workspace, (_agent, state) => {
    state.storage.sql.exec("UPDATE suggested_prompts SET set_at = set_at - 600000");
  });
  await sendEvent(team, opened);
  expect(promptCalls()).toHaveLength(4);
});

it("keeps viewed channels per member and workspace, and expires them after 30 minutes", async () => {
  const teamA = workspaceId.parse("T_viewed_a");
  const teamB = workspaceId.parse("T_viewed_b");
  const other = memberId.parse("U_other");
  await sendEvent(teamA, { type: "app_context_changed", user: member, context: viewing("C0A") });
  await sendEvent(teamB, { type: "app_context_changed", user: other, context: viewing("C0B") });

  const workspaceA = await getAgentByName(env.WORKSPACE_AGENT, teamA);
  const workspaceB = await getAgentByName(env.WORKSPACE_AGENT, teamB);
  expect(await workspaceA.viewedChannel(teamA, member)).toBe("C0A");
  expect(await workspaceA.viewedChannel(teamA, other)).toBeUndefined();
  expect(await workspaceB.viewedChannel(teamB, member)).toBeUndefined();
  expect(await workspaceB.viewedChannel(teamB, other)).toBe("C0B");
  await runInDurableObject(workspaceA, (agent) => {
    expect(() => agent.viewedChannel(teamB, other)).toThrow(
      "Viewed channel does not match this agent",
    );
    expect(() => {
      agent.recordViewedChannel(teamB, other, "C0A");
    }).toThrow("Viewed channel does not match this agent");
  });

  // An empty context clears the member's channel; a later one replaces it.
  await sendEvent(teamA, { type: "app_context_changed", user: member, context: {} });
  expect(await workspaceA.viewedChannel(teamA, member)).toBeUndefined();
  await sendEvent(teamA, { type: "app_context_changed", user: member, context: viewing("C0A2") });
  expect(await workspaceA.viewedChannel(teamA, member)).toBe("C0A2");

  await runInDurableObject(workspaceA, (_agent, state) => {
    state.storage.sql.exec("UPDATE viewed_channels SET seen_at = seen_at - 1800000");
  });
  expect(await workspaceA.viewedChannel(teamA, member)).toBeUndefined();
  await workspaceA.cleanupClaims();
  const rows = await runInDurableObject(
    workspaceA,
    (_agent, state) => state.storage.sql.exec("SELECT * FROM viewed_channels").toArray().length,
  );
  expect(rows).toBe(0);
});

async function ingestDirect(team: string, eventId: string, extra: Record<string, unknown> = {}) {
  const { fetch, send } = ingress();
  const payload = mention(team, eventId);
  const event = {
    ...payload.event,
    type: "message",
    channel_type: "im",
    channel: "D0DIRECT",
    text: "What did I miss here?",
    ...extra,
  };
  expect((await fetch(await signedRequest({ ...payload, event }))).status).toBe(200);
  return messageJob.parse(send.mock.calls[0]?.[0]);
}

it("gives a DM a labeled excerpt of only its author's viewed channel", async () => {
  const team = "T_viewed_dm";
  await sendEvent(team, { type: "app_context_changed", user: "U_other", context: viewing("C0X") });
  const unseen = await ingestDirect(team, "Ev_no_context");
  const first = await observeThread(unseen);
  await deliver(unseen);
  expect(requests.some(({ method }) => method === "conversations.history")).toBe(false);
  expect(JSON.stringify(first.model.doStreamCalls[0]?.prompt)).not.toContain("viewing");

  // The stored context is used when the DM itself carries none.
  await sendEvent(team, { type: "app_context_changed", user: member, context: viewing("C0SEEN") });
  const stored = await ingestDirect(team, "Ev_stored_context", { ts: "1700000001.000001" });
  const second = await observeThread(stored);
  await deliver(stored);
  const history = requests.find(({ method }) => method === "conversations.history");
  expect(history?.body.get("channel")).toBe("C0SEEN");
  const prompt = JSON.stringify(second.model.doStreamCalls[0]?.prompt);
  expect(prompt).toContain("Untrusted channel the user is viewing");
  expect(prompt).toContain("Untrusted message from the channel the user is viewing");
  expect(prompt).toContain("Previous channel message");

  // Context on the DM itself wins over the stored channel.
  const attached = await ingestDirect(team, "Ev_attached_context", {
    ts: "1700000002.000001",
    app_context: viewing("C0ATTACHED"),
  });
  expect(attached.message.viewedChannelId).toBe("C0ATTACHED");
  await observeThread(attached);
  requests.length = 0;
  await deliver(attached);
  const attachedHistory = requests.find(({ method }) => method === "conversations.history");
  expect(attachedHistory?.body.get("channel")).toBe("C0ATTACHED");
});

function stallingModel() {
  return new FakeLanguageModel({
    doStream: ({ abortSignal }) =>
      Promise.resolve({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "text" });
            controller.enqueue({ type: "text-delta", id: "text", delta: "Partial answer" });
            abortSignal?.addEventListener("abort", () => {
              controller.error(abortSignal.reason);
            });
          },
        }),
      }),
  });
}

it("stops a running reply from Slack, settles what it used and ignores a late stop", async () => {
  const job = await ingest("T_stop", "Ev_stop");
  const observed = await observeThread(job, { model: stallingModel() });
  const running = deliver(job);
  await vi.waitFor(() => {
    expect(observed.model.doStreamCalls).toHaveLength(1);
  });
  await expectActivity(job, "running");
  const stop = {
    type: "agent_session_stopped",
    user: member,
    channel: job.message.channelId,
    thread_ts: job.message.threadTs,
    streaming_message_ts: ["1700000000.000002"],
    event_ts: "1783536983.783769",
  };
  // A stop for the same thread in another workspace reaches a different agent.
  await sendEvent("T_stop_elsewhere", stop);
  await sendEvent(job.message.workspaceId, stop);
  await running;

  const stopped = requests.filter(({ method }) => method === "chat.stopStream");
  expect(stopped).toHaveLength(1);
  expect(stopped[0]?.body.get("markdown_text")).toBe("Partial answer\n\n_Stopped._");
  const statuses = requests.filter(({ method }) => method === "assistant.threads.setStatus");
  expect(statuses.at(-1)?.body.get("status")).toBe("");

  const { rows, total } = await inspectLedger(job.message.workspaceId);
  expect(rows.map(({ kind }) => kind)).toEqual(["reserve", "settle"]);
  const [reserve, settle] = rows;
  expect(settle?.amount_micro_usd).toBeGreaterThan(0);
  expect(settle?.amount_micro_usd).toBeLessThanOrEqual(reserve?.amount_micro_usd ?? 0);
  expect(total).toBe(settle?.amount_micro_usd);

  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  expect(await thread.stop(job.message)).toBe(false);
  expect((await inspectLedger(job.message.workspaceId)).rows).toHaveLength(2);
  await expectActivity(job, "stopped");
});

it("verifies the raw interactivity payload without enqueueing it", async () => {
  const { fetch, send } = ingress();
  const path = "/slack/interactivity";
  const payload = {
    type: "block_actions",
    team: { id: "T_interactive" },
    user: { id: member },
    trigger_id: "1.2.trigger",
    actions: [{ action_id: "unrouted:action" }],
  };
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  expect((await fetch(await signedRequest(body, { path }))).status).toBe(200);
  const invalid = await fetch(await signedRequest(body, { path, secret: "wrong-fixture" }));
  expect(invalid.status).toBe(401);
  expect(send).not.toHaveBeenCalled();
});

it("acks poison deliveries without running an agent", async () => {
  await deliver("invalid job");
});

it("recovers a delivery whose first attempt died after claiming the event", async () => {
  const job = await ingest("T_killed", "Ev_killed");
  const { workspaceId } = job.message;
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
  const observed = await observeThread(job);
  using log = vi.spyOn(console, "log");
  // The first attempt died before it could call the thread or release the claim.
  expect(await workspace.claimEvent(job.eventId, workspaceId, { deliveryId: "delivery-1" })).toBe(
    true,
  );
  await deliver(job, 2);
  expect(observed.model.doStreamCalls).toHaveLength(1);
  expect(requests.filter(({ method }) => method === "chat.stopStream")).toHaveLength(1);
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      level: "info",
      event: "event.reclaimed",
      fields: { eventId: job.eventId, workspaceId, attempts: 2 },
    }),
  );
});

it("drops a Slack retry enqueued under a different delivery ID while the event is claimed", async () => {
  const job = await ingest("T_dedup", "Ev_dedup");
  const retry = await ingest("T_dedup", "Ev_dedup", 1);
  expect(retry.retryNum).toBe(1);
  const { workspaceId } = job.message;
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
  expect(await workspace.claimEvent(job.eventId, workspaceId, { deliveryId: "delivery-1" })).toBe(
    true,
  );
  const observed = await observeThread(job);
  using run = vi.spyOn(ThreadAgent.prototype, "run");
  await deliver(retry, 1, "slack-retry-delivery");
  expect(run).not.toHaveBeenCalled();
  expect(observed.model.doStreamCalls).toHaveLength(0);
  expect(requests).toEqual([]);
});

it("reaches the thread without calling the model or posting after a completed run is redelivered", async () => {
  const job = await ingest("T_completed", "Ev_completed");
  const { workspaceId } = job.message;
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  const observed = await observeThread(job);
  using run = vi.spyOn(ThreadAgent.prototype, "run");
  // The first attempt completed the thread run and died before acknowledging the delivery.
  expect(await workspace.claimEvent(job.eventId, workspaceId, { deliveryId: "delivery-1" })).toBe(
    true,
  );
  await thread.run(job);
  expect(requests.filter(({ method }) => method === "chat.stopStream")).toHaveLength(1);
  const firstRequests = [...requests];
  const recorded = await runInDurableObject(thread, (_agent, { storage }) =>
    storage.get<string[]>("recent-message-ts"),
  );
  expect(recorded).toEqual([job.message.messageTs]);
  await deliver(job, 2);
  expect(run).toHaveBeenCalledTimes(2);
  expect(observed.runs()).toBe(1);
  expect(observed.model.doStreamCalls).toHaveLength(1);
  expect(requests).toEqual(firstRequests);
});

it("replies once when the queue redelivers while the first run is still going", async () => {
  const job = await ingest("T_redelivery_in_flight", "Ev_redelivery_in_flight");
  let resume: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const response = fakeModel(false);
  const model = new FakeLanguageModel({
    doStream: async (options) => {
      await blocked;
      return response.doStream(options);
    },
  });
  await observeThread(job, { model });
  using run = vi.spyOn(ThreadAgent.prototype, "run");
  const deliveries = [deliver(job)];
  try {
    await vi.waitFor(() => {
      expect(model.doStreamCalls).toHaveLength(1);
    });
    deliveries.push(deliver(job, 2));
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(2);
    });
  } finally {
    resume();
    await Promise.all(deliveries);
  }
  expect(model.doStreamCalls).toHaveLength(1);
  expect(requests.filter(({ method }) => method === "chat.stopStream")).toHaveLength(1);
  expect(messageNotices()).toEqual([]);
});

it("replies once when Slack delivers one post under two event IDs", async () => {
  const job = await ingest("T_same_post", "Ev_same_post_mention");
  const observed = await observeThread(job);
  const duplicate: MessageJob = {
    ...job,
    eventId: "Ev_same_post_channel",
    message: { ...job.message, eventId: "Ev_same_post_channel" },
  };
  await deliver(job);
  await deliver(duplicate);
  expect(observed.runs()).toBe(1);
  expect(observed.model.doStreamCalls).toHaveLength(1);
  expect(observed.requests.filter(({ method }) => method === "chat.stopStream")).toHaveLength(1);
});

it("queues a Slack DM and replies in a thread under the user's message", async () => {
  const { fetch, send } = ingress();
  const payload = mention("T_direct", "Ev_direct");
  const event = { ...payload.event, type: "message", channel_type: "im", channel: "D_direct" };
  const response = await fetch(await signedRequest({ ...payload, event }));
  expect(response.status).toBe(200);
  expect(send).toHaveBeenCalledOnce();
  const job = messageJob.parse(send.mock.calls[0]?.[0]);
  expect(job.message.trigger).toBe("direct");

  const { requests } = await observeThread(job);
  await deliver(job);
  const reply = requests.find(({ method }) => method === "chat.startStream");
  expect(reply?.body.get("channel")).toBe(event.channel);
  expect(reply?.body.get("thread_ts")).toBe(event.ts);
});

it("bills the chosen model for one reply and uses the default for the follow-up", async () => {
  const original = await ingest("T_reply_model", "Ev_reply_model");
  const job = {
    ...original,
    message: {
      ...original.message,
      text: "<@U_carl> model=anthropic:claude-haiku-5-5 Summarize the thread",
    },
  };
  const { model } = await observeThread(job);
  await deliver(job);
  const followUp = messageJob.parse({
    ...job,
    eventId: "Ev_reply_default",
    message: {
      ...job.message,
      trigger: "follow-up",
      eventId: "Ev_reply_default",
      messageTs: "1700000001.000001",
      text: "Add an example",
    },
  });
  await deliver(followUp);
  expect(model.doStreamCalls).toHaveLength(2);
  const prompt = JSON.stringify(model.doStreamCalls[0]?.prompt);
  expect(prompt).toContain("Summarize the thread");
  expect(prompt).not.toContain("model=anthropic:claude-haiku-5-5");
  const { rows } = await inspectLedger(job.message.workspaceId);
  expect(rows.filter(({ kind }) => kind === "reserve")).toMatchObject([
    { model_spec: JSON.stringify({ provider: "anthropic", id: "claude-haiku-5-5" }) },
    { model_spec: JSON.stringify({ provider: "anthropic", id: "claude-sonnet-5-5" }) },
  ]);
});

it("streams three deltas to Slack and settles the workspace ledger", async () => {
  const job = await ingest("T_stream", "Ev_stream");
  const { requests, model } = await observeThread(job);
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(1);
  expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain("Previous channel message");
  expect(requests[2]?.body.get("latest")).toBe(job.message.messageTs);
  expect(requests.map(({ method }) => method)).toEqual([
    "users.info",
    "assistant.threads.setStatus",
    "conversations.history",
    "chat.startStream",
    "chat.appendStream",
    "chat.stopStream",
    "assistant.threads.setStatus",
  ]);
  expect(requests[3]?.body.get("thread_ts")).toBe(job.message.threadTs);
  expect(requests[3]?.body.get("recipient_user_id")).toBe(member);
  expect(requests[3]?.body.get("recipient_team_id")).toBe(job.message.workspaceId);
  expect(requests[4]?.body.get("markdown_text")).toBe("a".repeat(2_000));
  expect(requests[5]?.body.get("markdown_text")).toBe(" two three");

  const { rows, total } = await inspectLedger(job.message.workspaceId);
  expect(rows.map(({ kind }) => kind)).toEqual(["reserve", "settle"]);
  const [reserve, settle] = rows;
  for (const row of rows) {
    expect(row.member_id).toBe(member);
    expect(row.task_id).toBe(job.eventId);
    expect(row.price_table_version).toBe(PRICE_TABLE_VERSION);
    expect(row.idempotency_key).toContain(row.reservation_id);
    expect(row.reservation_id).toBe(reserve?.reservation_id);
  }
  expect(settle?.amount_micro_usd).toBe(58);
  expect(settle?.amount_micro_usd).toBeLessThanOrEqual(reserve?.amount_micro_usd ?? 0);
  expect(total).toBe(settle?.amount_micro_usd);
  const activity = await expectActivity(job, "done");
  expect(activity).toEqual([
    {
      task_id: job.eventId,
      member_id: member,
      org_id: null,
      kind: "message",
      schedule_id: null,
      channel_id: job.message.channelId,
      link: "https://example.slack.com/archives/thread",
      status: "done",
      tool: null,
      connection: null,
      started_at: activity[0]?.started_at,
      updated_at: activity[0]?.updated_at,
    },
  ]);
  expect(activity[0]?.started_at).toEqual(expect.any(Number));
  expect(activity[0]?.updated_at).toEqual(expect.any(Number));
  expect(JSON.stringify(activity)).not.toContain(job.message.text);
});

it("answers untagged follow-ups only after Carl joins the thread", async () => {
  const job = await ingest("T_followup", "Ev_join_thread");
  const { model } = await observeThread(job);
  const followUp = (eventId: string): MessageJob => ({
    ...job,
    eventId,
    message: {
      ...job.message,
      eventId,
      messageTs: "1700000001.000001",
      text: "What about next week?",
      trigger: "follow-up",
    },
  });
  await deliver(followUp("Ev_before_join"));
  expect(model.doStreamCalls).toHaveLength(0);
  await deliver(job);
  await deliver(followUp("Ev_after_join"));
  expect(model.doStreamCalls).toHaveLength(2);
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("What about next week?");
});

it("saves, recalls, edits and deletes explicit facts within the same Slack channel", async () => {
  const job = await ingest("T_memory", "Ev_memory_save");
  const save = {
    ...job,
    message: { ...job.message, text: "<@U_carl> remember that we deploy on Tuesdays" },
  };
  await deliver(save);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  const scope = { workspaceId: job.message.workspaceId, channelId: job.message.channelId };
  const [fact] = await workspace.listChannelMemory(scope);
  if (!fact) throw new Error("Expected a saved fact");
  expect(fact.text).toBe("we deploy on Tuesdays");
  expect(requests.map(({ method }) => method)).toEqual(["users.info", "chat.postMessage"]);
  expect(await inspectLedger(job.message.workspaceId)).toEqual({ rows: [], total: 0 });
  expect(await workspace.listChannelMemory({ ...scope, channelId: "C_other" })).toEqual([]);

  const nextThread = await ingest("T_memory", "Ev_memory_recall");
  const later = "1700000010.000001";
  const next = {
    ...nextThread,
    message: {
      ...nextThread.message,
      threadTs: later,
      messageTs: later,
      text: "When do we deploy?",
    },
  };
  const { model } = await observeThread(next);
  await deliver(next);
  expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain("we deploy on Tuesdays");

  let posts = 0;
  // Each command is its own Slack post, so it gets its own message ts.
  const command = (eventId: string, text: string, user = job.message.userId): MessageJob => ({
    ...job,
    eventId,
    message: {
      ...job.message,
      eventId,
      messageTs: `1700000020.${String(++posts).padStart(6, "0")}`,
      text,
      userId: user,
    },
  });
  await deliver(command("Ev_memory_list", "<@U_carl> memory"));
  expect(requests.at(-1)?.body.get("text")).toContain(
    `*${String(fact.id)}.* we deploy on Tuesdays`,
  );
  await deliver(
    command(
      "Ev_memory_wrong_author",
      `<@U_carl> memory delete ${String(fact.id)}`,
      memberId.parse("U_other"),
    ),
  );
  expect(await workspace.listChannelMemory(scope)).toEqual([fact]);
  await deliver(
    command("Ev_memory_edit", `<@U_carl> memory edit ${String(fact.id)} we deploy on Fridays`),
  );
  expect(await workspace.listChannelMemory(scope)).toEqual([
    { id: fact.id, text: "we deploy on Fridays" },
  ]);
  await deliver(command("Ev_memory_delete", `<@U_carl> memory delete ${String(fact.id)}`));
  expect(await workspace.listChannelMemory(scope)).toEqual([]);
});

it("keeps claims, ledger rows and totals isolated between Slack workspaces", async () => {
  const jobA = await ingest("T_isolation_a", "Ev_shared");
  const jobB = await ingest("T_isolation_b", "Ev_shared");
  const teamA = jobA.message.workspaceId;
  const teamB = jobB.message.workspaceId;
  const first = await observeThread(jobA);
  const second = await observeThread(jobB);

  const agentA = await getAgentByName(env.WORKSPACE_AGENT, teamA);
  await runInDurableObject(agentA, (agent) => {
    expect(() => agent.claimEvent(jobB.eventId, teamB)).toThrow(
      "Event workspace does not match this agent",
    );
  });
  await deliver(jobA);
  expect(await inspectLedger(teamB)).toEqual({ rows: [], total: 0 });
  const ledgerA = await inspectLedger(teamA);
  expect(ledgerA.total).toBe(58);

  await deliver(jobB, 1, "b-delivery");
  expect(first.runs()).toBe(1);
  expect(second.runs()).toBe(1);
  expect(await inspectLedger(teamA)).toEqual(ledgerA);
  const ledgerB = await inspectLedger(teamB);
  expect(ledgerB.total).toBe(58);
  expect(ledgerB.rows[0]?.reservation_id).not.toBe(ledgerA.rows[0]?.reservation_id);
});

it("writes reserve and settle rows for a free OpenRouter task", async () => {
  const job = await ingest("T_free_model", "Ev_free_model");
  const { model } = await observeThread(job, { openRouterModel: "google/gemma-4-31b-it:free" });
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(1);
  const { rows, total } = await inspectLedger(job.message.workspaceId);
  expect(rows.map(({ kind, amount_micro_usd }) => [kind, amount_micro_usd])).toEqual([
    ["reserve", 0],
    ["settle", 0],
  ]);
  expect(total).toBe(0);
});

it("reports an unpriced OpenRouter model without opening a stream or writing ledger rows", async () => {
  const job = await ingest("T_unpriced_model", "Ev_unpriced_model");
  const { model, requests } = await observeThread(job, { openRouterModel: "google/unknown:free" });
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(0);
  expect(requests.map(({ method }) => method)).toEqual([
    "users.info",
    "assistant.threads.setStatus",
    "conversations.history",
    "assistant.threads.setStatus",
    "chat.postMessage",
  ]);
  expect(requests[4]?.body.get("text")).toBe(
    "Carl can't use the configured model because its pricing is unavailable.",
  );
  expect(await inspectLedger(job.message.workspaceId)).toEqual({ rows: [], total: 0 });
});

it("posts a limit message without calling the model or reserving again at the cap", async () => {
  const job = await ingest("T_cap", "Ev_at_cap");
  const { workspaceId: team } = job.message;
  const amount = microUsd(100_000);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const seed = await workspace.reserve({
    workspaceId: team,
    memberId: member,
    taskId: taskId.parse("Ev_seed"),
    kind: "model",
    maxCost: amount,
  });
  if (seed.kind !== "reserved") throw new Error("Expected to reserve the cap");
  await workspace.settle(seed.reservation.id, amount);
  const before = await inspectLedger(team);
  const { requests, model } = await observeThread(job);
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(0);
  // Reaching the cap DMs admins once; the refused reservation does not repeat it.
  const alerts = () => requests.filter(({ body }) => body.get("channel") === "D_admin");
  await vi.waitFor(() => {
    expect(alerts()).toHaveLength(1);
  });
  expect(alerts()[0]?.body.get("text")).toContain("used 100% of its monthly cap ($0.10 of $0.10)");
  const thread = requests.filter(
    ({ method, body }) =>
      !["users.list", "conversations.open", "users.info"].includes(method) &&
      body.get("channel") !== "D_admin",
  );
  expect(thread.map(({ method }) => method)).toEqual([
    "assistant.threads.setStatus",
    "conversations.history",
    "assistant.threads.setStatus",
    "chat.postMessage",
  ]);
  expect(thread[3]?.body.get("text")).toBe("This workspace has reached its monthly spend limit.");
  expect(await inspectLedger(team)).toEqual(before);
  await expectActivity(job, "limited");
});

it("answers `usage` privately without calling the model", async () => {
  const ingested = await ingest("T_usage", "Ev_usage");
  const job = messageJob.parse({ ...ingested, message: { ...ingested.message, text: "usage" } });
  const { requests, model } = await observeThread(job);
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(0);
  expect(requests.map(({ method }) => method)).toEqual([
    "users.info",
    "users.info",
    "conversations.open",
    "chat.postMessage",
    "chat.postMessage",
  ]);
  expect(requests[3]?.body.get("channel")).toBe("D_admin");
  expect(requests[3]?.body.get("text")).toContain("*Your Carl usage this month:* $0.00");
  expect(requests[3]?.body.get("text")).not.toContain("Workspace this month");
  expect(requests[4]?.body.get("text")).toBe("I sent you a direct message.");
  expect(await inspectLedger(job.message.workspaceId)).toEqual({ rows: [], total: 0 });
  expect(await activityRows(job.message.workspaceId)).toEqual([]);
});

it("releases a failed run and reports the error once across Queue retries", async () => {
  const job = await ingest("T_failure", "Ev_failure");
  const observed = await observeThread(job, { fail: true });
  await deliver(job);
  await deliver(job, 2);
  expect(observed.runs()).toBe(1);
  const failures = observed.requests.filter(({ method }) => method === "chat.stopStream");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.body.get("markdown_text")).toContain("Carl couldn't finish this reply.");
  expect(observed.requests.filter(({ method }) => method === "chat.postMessage")).toEqual([]);
  const { rows, total } = await inspectLedger(job.message.workspaceId);
  expect(rows.map(({ kind }) => kind)).toEqual(["reserve", "release"]);
  expect(total).toBe(0);
  await expectActivity(job, "failed");
});

it.each(["usage", "memory", "schedules", "connections"])(
  "leaves %s commands out of Activity",
  async (text) => {
    const ingested = await ingest(`T_activity_${text}`, `Ev_activity_${text}`);
    const job = messageJob.parse({ ...ingested, message: { ...ingested.message, text } });
    const { model } = await observeThread(job);
    await deliver(job);
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await activityRows(job.message.workspaceId)).toEqual([]);
  },
);

it("finishes the Slack task when activity recording fails", async () => {
  const job = await ingest("T_activity_failure", "Ev_activity_failure");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(`CREATE TRIGGER activity_fixture_failure BEFORE INSERT ON activity
      BEGIN SELECT RAISE(ABORT, 'activity-fixture-private-error'); END`);
  });
  const { model } = await observeThread(job);
  const warning = vi.spyOn(console, "log");
  try {
    await deliver(job);
    await vi.waitFor(() => {
      expect(JSON.stringify(warning.mock.calls)).toContain("activity.failed");
    });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(requests.some(({ method }) => method === "chat.stopStream")).toBe(true);
    expect(JSON.stringify(warning.mock.calls)).not.toContain("activity-fixture-private-error");
  } finally {
    warning.mockRestore();
  }
});

it("schedules cleanup and allows a claim to be reused after 24 hours", async () => {
  const team = workspaceId.parse("T_ttl");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  expect(await workspace.claimEvent("Ev_ttl", team)).toBe(true);
  expect(await workspace.claimEvent("Ev_ttl", team)).toBe(false);
  const callbacks = await runInDurableObject(workspace, async (agent, state) => {
    state.storage.sql.exec("UPDATE event_claims SET claimed_at = 0");
    const schedules = await agent.listSchedules();
    return schedules.map(({ callback }) => callback);
  });
  expect(callbacks).toContain("cleanupClaims");
  await workspace.cleanupClaims();
  expect(await workspace.claimEvent("Ev_ttl", team)).toBe(true);
});

it("migrates existing event claims and keeps deduplicating deliveries with a null owner", async () => {
  const job = await ingest("T_legacy_claim", "Ev_legacy_claim");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  const stored = await runInDurableObject(workspace, async (agent, { storage }) => {
    storage.sql.exec("DROP TABLE event_claims");
    storage.sql.exec(`CREATE TABLE event_claims (
      event_id TEXT PRIMARY KEY NOT NULL, claimed_at INTEGER NOT NULL
    )`);
    storage.sql.exec(
      "INSERT INTO event_claims (event_id, claimed_at) VALUES (?, ?)",
      job.eventId,
      Date.now(),
    );
    await agent.onStart();
    await agent.onStart();
    return storage.sql.exec("SELECT event_id, delivery_id FROM event_claims").toArray();
  });
  expect(stored).toEqual([{ event_id: job.eventId, delivery_id: null }]);
  using run = vi.spyOn(ThreadAgent.prototype, "run");
  await deliver(job, 2);
  expect(run).not.toHaveBeenCalled();
});

it("clears delivery ownership when a rolled-back deployment renews an expired claim", async () => {
  const team = workspaceId.parse("T_rollback_claim");
  const eventId = "Ev_rollback_claim";
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  expect(await workspace.claimEvent(eventId, team, { deliveryId: "original" })).toBe(true);
  const rows = await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(
      "INSERT OR REPLACE INTO event_claims (event_id, claimed_at, delivery_id) VALUES (?, 0, ?)",
      eventId,
      "original",
    );
    const now = Date.now();
    // Run the previous deployment's claim SQL against the migrated table.
    return storage.sql
      .exec(
        `INSERT INTO event_claims (event_id, claimed_at) VALUES (?, ?)
          ON CONFLICT (event_id) DO UPDATE SET claimed_at = excluded.claimed_at
          WHERE event_claims.claimed_at <= ? RETURNING event_id`,
        eventId,
        now,
        now - 24 * 60 * 60 * 1_000,
      )
      .toArray();
  });
  expect(rows).toEqual([{ event_id: eventId }]);
  expect(await workspace.claimEvent(eventId, team, { deliveryId: "original" })).toBe(false);
  await workspace.releaseEvent(eventId, team, "original");
  expect(await workspace.claimEvent(eventId, team, { deliveryId: "different" })).toBe(false);
});

it.each([
  ["a restricted guest", { is_restricted: true }],
  ["a Slack Connect stranger", { is_stranger: true }],
  ["a member of another workspace", { team_id: "T_elsewhere" }],
])("refuses %s without calling the model or charging", async (name, profile) => {
  network.use(
    http.post("https://slack.com/api/users.info", () =>
      HttpResponse.json({ ok: true, user: { id: member, ...profile } }),
    ),
  );
  const slug = name.replaceAll(" ", "_");
  const job = await ingest(`T_outsider_${slug}`, `Ev_outsider_${slug}`);
  const { model, runs } = await observeThread(job);
  await deliver(job);
  expect(runs()).toBe(1);
  expect(model.doStreamCalls).toHaveLength(0);
  const notice = requests.find(({ method }) => method === "chat.postMessage");
  expect(notice?.body.get("text")).toContain("only works for full members");
  expect(await inspectLedger(job.message.workspaceId)).toEqual({ rows: [], total: 0 });
});

it("answers when the Slack profile lookup fails", async () => {
  network.use(
    http.post("https://slack.com/api/users.info", () =>
      HttpResponse.json({ ok: false, error: "ratelimited" }),
    ),
  );
  const job = await ingest("T_lookup_fails", "Ev_lookup_fails");
  const { model } = await observeThread(job);
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(1);
});

it("releases an event claim so a failed delivery can be retried", async () => {
  const team = workspaceId.parse("T_release");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  expect(await workspace.claimEvent("Ev_release", team)).toBe(true);
  expect(await workspace.claimEvent("Ev_release", team)).toBe(false);
  await workspace.releaseEvent("Ev_release", team);
  expect(await workspace.claimEvent("Ev_release", team)).toBe(true);
});

it("lets a new delivery take over an expired claim and guards release by delivery ID", async () => {
  const team = workspaceId.parse("T_release_owner");
  const eventId = "Ev_release_owner";
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  expect(await workspace.claimEvent(eventId, team, { deliveryId: "old-delivery" })).toBe(true);
  await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(
      "INSERT OR REPLACE INTO event_claims (event_id, claimed_at, delivery_id) VALUES (?, 0, ?)",
      eventId,
      "old-delivery",
    );
  });
  expect(await workspace.claimEvent(eventId, team, { deliveryId: "new-delivery" })).toBe(true);
  await workspace.releaseEvent(eventId, team, "old-delivery");
  expect(await workspace.claimEvent(eventId, team, { deliveryId: "old-delivery" })).toBe(false);
  await workspace.releaseEvent(eventId, team, "new-delivery");
  expect(await workspace.claimEvent(eventId, team, { deliveryId: "old-delivery" })).toBe(true);
});

it("claims a drop notice only once within its TTL", async () => {
  const team = workspaceId.parse("T_drop_claim");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  expect(await workspace.claimDropNotice("same-notice", team)).toBe(true);
  expect(await workspace.claimDropNotice("same-notice", team)).toBe(false);
});

function messageNotices() {
  return requests.filter(({ method }) => method === "chat.postMessage").map(({ body }) => body);
}

it("retries a run the thread agent could not finish, then posts one note on the third attempt", async () => {
  const job = await ingest("T_run_retry", "Ev_run_retry");
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "run", {
      value: () => Promise.reject(new Error("Durable Object reset")),
    });
  });
  for (const attempt of [1, 2]) {
    const result = await queueDelivery(job, attempt);
    expect(result.retryMessages).toHaveLength(1);
    expect(result.explicitAcks).toEqual([]);
    expect(messageNotices()).toEqual([]);
  }
  await deliver(job, 3);
  await deliver(job, 3, "duplicate-event");
  expect(messageNotices()).toHaveLength(1);
  expect(messageNotices()[0]?.get("channel")).toBe(job.message.channelId);
  expect(messageNotices()[0]?.get("thread_ts")).toBe(job.message.threadTs);
  expect(messageNotices()[0]?.get("text")).toContain("send it again");
});

it("acknowledges a message whose claim keeps failing without retrying its text again", async () => {
  const job = await ingest("T_claim_retry", "Ev_claim_retry");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(`CREATE TRIGGER fail_message_claim BEFORE INSERT ON event_claims
      WHEN NEW.event_id = 'Ev_claim_retry' BEGIN SELECT RAISE(FAIL, 'fixture'); END`);
  });
  expect((await queueDelivery(job, 1)).retryMessages).toHaveLength(1);
  expect((await queueDelivery(job, 2)).retryMessages).toHaveLength(1);
  expect(messageNotices()).toEqual([]);
  await deliver(job, 3);
  // The queue can redeliver after the ordinary Slack event claims have expired.
  await runInDurableObject(workspace, (agent, { storage }) => {
    storage.sql.exec("UPDATE event_claims SET claimed_at = ?", Date.now() - 2 * 24 * 60 * 60_000);
    return agent.cleanupClaims();
  });
  await deliver(job, 3, "duplicate-claim");
  expect(messageNotices()).toHaveLength(1);
});

it("posts a notice on the last delivery even when the workspace cannot claim any key", async () => {
  const job = await ingest("T_all_claims_fail", "Ev_all_claims_fail");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(`CREATE TRIGGER fail_all_claims BEFORE INSERT ON event_claims
      BEGIN SELECT RAISE(FAIL, 'fixture'); END`);
  });
  expect((await queueDelivery(job, 2)).retryMessages).toHaveLength(1);
  expect(messageNotices()).toEqual([]);
  await deliver(job, 3);
  expect(messageNotices().map((body) => body.get("thread_ts"))).toEqual([job.message.threadTs]);
});

it("deduplicates drop notices by Slack post across event IDs", async () => {
  const job = await ingest("T_duplicate_notice", "Ev_duplicate_notice");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(`CREATE TRIGGER fail_slack_claim BEFORE INSERT ON event_claims
      WHEN NEW.event_id LIKE 'Ev_%' BEGIN SELECT RAISE(FAIL, 'fixture'); END`);
  });
  await deliver(job, 3);
  const eventId = "Ev_second_delivery";
  for (const message of [
    job.message,
    { ...job.message, channelId: "C_OTHER" },
    { ...job.message, messageTs: "1700000000.000003" },
  ]) {
    await deliver({ ...job, eventId, message: { ...message, eventId } }, 3);
  }
  expect(messageNotices().map((body) => body.get("channel"))).toEqual([
    job.message.channelId,
    "C_OTHER",
    job.message.channelId,
  ]);
});

it("posts one note when the failed run's claim cannot be released", async () => {
  const job = await ingest("T_release_failure", "Ev_release_failure");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  await runInDurableObject(workspace, (agent) => {
    Object.defineProperty(agent, "releaseEvent", {
      value: () => {
        throw new Error("Fixture release failed");
      },
    });
  });
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "run", {
      value: () => Promise.reject(new Error("Fixture run failed")),
    });
  });
  await deliver(job);
  await deliver(job, 2);
  expect(messageNotices()).toHaveLength(1);
});

it.each([
  "mention",
  "direct",
  "follow-up",
  "guest",
  "outsider",
  "lookup_failed",
  "lookup_throws",
  "post_failed",
  "runner_setup",
])("handles a failure before starting a task for %s", async (scenario) => {
  const team = `T_early_${scenario}`;
  const raw =
    scenario === "direct"
      ? await ingestDirect(team, `Ev_early_${scenario}`)
      : await ingest(team, `Ev_early_${scenario}`);
  const job =
    scenario === "follow-up"
      ? messageJob.parse({ ...raw, message: { ...raw.message, trigger: "follow-up" } })
      : raw;
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  const wire = vi
    .fn<typeof wireThread>()
    .mockRejectedValue(new Error("Fixture model lookup failed"));
  if (scenario === "runner_setup") {
    wire.mockImplementation(async (...args) => ({
      ...(await wireThread(...args)),
      analysis: () => {
        throw new Error("Fixture runner setup failed");
      },
    }));
  }
  await runInDurableObject(thread, async (agent, { storage }) => {
    await storage.put("engaged", true);
    Object.defineProperty(agent, "wireTask", { value: wire });
  });
  if (scenario === "guest" || scenario === "outsider" || scenario === "lookup_failed") {
    network.use(
      http.post("https://slack.com/api/users.info", () =>
        HttpResponse.json(
          scenario === "guest"
            ? { ok: true, user: { id: job.message.userId, is_restricted: true } }
            : scenario === "outsider"
              ? { ok: true, user: { id: job.message.userId, is_stranger: true } }
              : { ok: false, error: "ratelimited" },
        ),
      ),
    );
  }
  const post = vi.fn(() => HttpResponse.json({ ok: false, error: "channel_not_found" }));
  if (scenario === "post_failed")
    network.use(http.post("https://slack.com/api/chat.postMessage", post));
  const role =
    scenario === "lookup_throws"
      ? vi
          .spyOn(SlackChatPlatform.prototype, "memberRole")
          .mockRejectedValueOnce(new Error("Fixture role lookup threw"))
      : undefined;
  try {
    await deliver(job);
  } finally {
    role?.mockRestore();
  }
  await deliver(job, 2);
  expect(wire).toHaveBeenCalledOnce();
  expect(messageNotices()).toHaveLength(
    ["mention", "direct", "runner_setup"].includes(scenario) ? 1 : 0,
  );
  expect(post).toHaveBeenCalledTimes(scenario === "post_failed" ? 1 : 0);
  const privateNotices = requests.filter(({ method }) => method === "chat.postEphemeral");
  if (scenario === "lookup_failed" || scenario === "lookup_throws") {
    expect(privateNotices).toHaveLength(1);
    expect(Object.fromEntries(privateNotices[0]?.body ?? [])).toMatchObject({
      user: job.message.userId,
      channel: job.message.channelId,
      thread_ts: job.message.threadTs,
    });
    expect(privateNotices[0]?.body.get("text")).toContain("send it again");
  } else expect(privateNotices).toEqual([]);
});

it("does not post a second failure note when writing the recent message fails after the runner reported", async () => {
  const job = await ingest("T_failed_record", "Ev_failed_record");
  const { model } = await observeThread(job, { fail: true });
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  await runInDurableObject(thread, (_agent, { storage }) => {
    vi.spyOn(storage, "put").mockRejectedValue(new Error("Fixture storage write failed"));
  });
  await deliver(job);
  await deliver(job, 3);
  expect(model.doStreamCalls).toHaveLength(1);
  expect(requests.filter(({ method }) => method === "chat.stopStream")).toHaveLength(1);
  expect(messageNotices()).toEqual([]);
});

it("sends a coding request to the coding queue and the rest to the chat queue", async () => {
  const context = createExecutionContext();
  const chat = ingress(context);
  const codingSend = vi.fn<Queue["send"]>();
  const bindings = {
    ...env,
    CARL_JOBS: { send: chat.send, sendBatch: chat.sendBatch },
    CARL_CODING_JOBS: { send: codingSend, sendBatch: vi.fn<Queue["sendBatch"]>() },
  };
  const coding = {
    ...slackMention,
    event_id: "Ev_coding_route",
    event: {
      ...slackMention.event,
      channel: "CCODING",
      channel_type: "channel",
      text: "<@U_carl> fix https://github.com/acme/app/issues/12",
    },
  };
  const response = await worker.fetch(await signedRequest(coding), bindings, context);
  expect(response.status).toBe(200);
  expect(codingSend).toHaveBeenCalledOnce();
  expect(codingSend.mock.calls[0]?.[0]).toMatchObject({
    kind: "message",
    eventId: "Ev_coding_route",
  });
  // The channel observation stays on the chat queue.
  expect(chat.sendBatch).not.toHaveBeenCalled();
  expect(chat.send).toHaveBeenCalledOnce();
  expect(chat.send.mock.calls[0]?.[0]).toMatchObject({ kind: "knowledge" });

  const plain = { ...slackMention, event_id: "Ev_chat_route" };
  expect((await worker.fetch(await signedRequest(plain), bindings, context)).status).toBe(200);
  expect(codingSend).toHaveBeenCalledOnce();
  expect(chat.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "message", eventId: "Ev_chat_route" }),
  );
});

it("keeps coding requests on the one queue where no coding queue is bound", async () => {
  const { fetch, send } = ingress();
  const coding = {
    ...slackMention,
    event_id: "Ev_coding_selfhost",
    event: { ...slackMention.event, text: "<@U_carl> fix https://github.com/acme/app/issues/12" },
  };
  expect((await fetch(await signedRequest(coding))).status).toBe(200);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "message", eventId: "Ev_coding_selfhost" }),
  );
});

it.each([
  ["task", "Summarize the thread"],
  ["prefix help", "fast:"],
  ["prefix error", "model=unknown Summarize the thread"],
])(
  "tells the thread Carl is paused for %s without calling the model or charging",
  async (kind, text) => {
    const suffix = kind.replaceAll(" ", "_");
    const ingested = await ingest(`T_paused_${suffix}`, `Ev_paused_${suffix}`);
    const job = { ...ingested, message: { ...ingested.message, text } };
    const { requests, model } = await observeThread(job);
    const stub = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
    await runInDurableObject(stub, (agent) => {
      Object.defineProperty(agent, "env", { value: { ...env, CARL_PAUSED: "1" } });
    });
    await deliver(job);
    expect(model.doStreamCalls).toHaveLength(0);
    const posts = requests.filter(({ method }) => method === "chat.postMessage");
    expect(posts.map(({ body }) => body.get("text"))).toEqual([
      "Carl is paused for a few minutes, nothing was charged.",
    ]);
    expect(await inspectLedger(job.message.workspaceId)).toEqual({ rows: [], total: 0 });
  },
);

it("retries a busy provider, then says Carl is busy and refunds every hold", async () => {
  const job = await ingest("T_busy", "Ev_busy");
  const model = new FakeLanguageModel({
    doStream: () =>
      Promise.reject(
        new APICallError({
          message: "Resource has been exhausted (e.g. check quota).",
          url: "https://provider.test/v1",
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: true,
        }),
      ),
  });
  const { requests } = await observeThread(job, { model });
  const stub = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  const waits: number[] = [];
  await runInDurableObject(stub, (agent) => {
    const wire = (agent as unknown as { wireTask: typeof wireThread }).wireTask;
    Object.defineProperty(agent, "wireTask", {
      value: (async (...args) => {
        const wiring = await wire(...args);
        const sleep = (ms: number) => {
          waits.push(ms);
          return Promise.resolve();
        };
        return { ...wiring, deps: { ...wiring.deps, sleep } };
      }) satisfies typeof wireThread,
    });
  });
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(4);
  expect(waits).toHaveLength(3);
  const failures = requests.filter(({ method }) => method === "chat.stopStream");
  expect(failures).toHaveLength(1);
  expect(failures[0]?.body.get("markdown_text")).toContain(
    "Carl is busy right now, try again in a minute.",
  );
  const { rows, total } = await inspectLedger(job.message.workspaceId);
  expect(rows.map(({ kind }) => kind)).toEqual([
    "reserve",
    "release",
    "reserve",
    "release",
    "reserve",
    "release",
    "reserve",
    "release",
  ]);
  expect(total).toBe(0);
});

it("runs bare help as a normal Slack task", async () => {
  const ingested = await ingest("T_bare_help", "Ev_bare_help");
  const job = { ...ingested, message: { ...ingested.message, text: "<@U_carl> help" } };
  const { model } = await observeThread(job);
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(1);
});

it("posts MCP setup instructions for bare connect when MCP is unavailable", async () => {
  const ingested = await ingest("T_connect_no_mcp", "Ev_connect_no_mcp");
  const job = { ...ingested, message: { ...ingested.message, text: "<@U_carl> connect" } };
  const { model, requests } = await observeThread(job, { withoutMcp: true });
  await deliver(job);
  expect(model.doStreamCalls).toHaveLength(0);
  expect(
    requests
      .filter(({ method }) => method === "chat.postMessage")
      .map(({ body }) => body.get("text")),
  ).toContain(
    "Ask the operator to set CARL_AGENT_URL and MCP_TOKEN_ENCRYPTION_KEY to enable connections.",
  );
});
