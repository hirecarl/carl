import { memberId, workspaceId } from "@carl/core";
import type { ModelKeyProvider, WorkspaceId } from "@carl/core";
import { FakeLanguageModel, signSlackRequest } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { simulateReadableStream } from "ai";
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
import { answerJob, messageJob, threadAgentName } from "../src/job.js";
import { wireThread } from "../src/wiring/thread.js";

const network = setupNetwork();
const admin = memberId.parse("U_ADMIN");
const requests: { method: string; body: URLSearchParams }[] = [];
let guest: string | undefined;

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
  guest = undefined;
  let posted = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      if (method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl" });
      const body = new URLSearchParams();
      for (const [key, value] of await request.formData())
        if (typeof value === "string") body.append(key, value);
      requests.push({ method, body });
      if (method === "users.info") {
        const id = body.get("user");
        return HttpResponse.json({
          ok: true,
          user: { id, is_admin: id === admin, is_restricted: id === guest },
        });
      }
      if (method === "conversations.history" || method === "conversations.replies")
        return HttpResponse.json({ ok: true, messages: [] });
      return HttpResponse.json({ ok: true, ts: `1700000000.00000${String(++posted)}` });
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

const usage = {
  inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};
const options = ["Monday <!channel>", "Friday"];

/** Asks with buttons on the first call, then answers in words or calls `then`. */
function askingModel(then?: { toolName: string; input: string }) {
  let calls = 0;
  return new FakeLanguageModel({
    doStream: () => {
      const call = calls++;
      const ask = call === 0;
      const write = call === 1 ? then : undefined;
      return Promise.resolve({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...(ask
              ? [
                  {
                    type: "tool-call" as const,
                    toolCallId: "ask-1",
                    toolName: "ask_member",
                    input: JSON.stringify({ question: "Which day?", options }),
                  },
                ]
              : write
                ? [{ type: "tool-call" as const, toolCallId: "write-1", ...write }]
                : [
                    { type: "text-start" as const, id: "t" },
                    { type: "text-delta" as const, id: "t", delta: "Booked." },
                    { type: "text-end" as const, id: "t" },
                  ]),
            {
              type: "finish" as const,
              finishReason:
                ask || write
                  ? { unified: "tool-calls" as const, raw: "tool_use" }
                  : { unified: "stop" as const, raw: "stop" },
              usage,
            },
          ],
        }),
      });
    },
  });
}

let teams = 0;

async function deliver(body: unknown) {
  const batch = createMessageBatch("carl-jobs", [
    { id: crypto.randomUUID(), timestamp: Date.now(), attempts: 1, body },
  ]);
  const context = createExecutionContext();
  await worker.queue(batch, env, context);
  const result = await getQueueResult(batch, context);
  expect(result.retryMessages).toEqual([]);
}

function message(team: WorkspaceId, userId: string, text: string, ts: string) {
  const eventId = `Ev_${team}_${ts.replace(".", "_")}`;
  return messageJob.parse({
    eventId,
    retryNum: 0,
    message: {
      workspaceId: team,
      channelId: "C123",
      threadTs: "1699999999.000001",
      messageTs: ts,
      userId,
      eventId,
      text,
      trigger: "mention",
    },
  });
}

/** A thread where U_asker asked for something and Carl answered with buttons. */
async function asked(then?: { toolName: string; input: string }) {
  teams++;
  const team = workspaceId.parse(`T_ASK${String(teams)}`);
  const job = message(team, "U_asker", "Book the review", "1699999999.000001");
  const name = threadAgentName(job.message);
  const stub = await getAgentByName(env.THREAD_AGENT, name);
  const model = askingModel(then);
  const models: ModelKeyProvider = {
    resolve: (_workspace, spec) => Promise.resolve({ model, spec }),
  };
  await runInDurableObject(stub, (agent) => {
    Object.defineProperty(agent, "wireTask", {
      value: ((bindings, workspace) =>
        wireThread(bindings, workspace, { models })) satisfies typeof wireThread,
    });
  });
  await deliver(job);
  const card = requests.findLast(
    ({ method, body }) => method === "chat.postMessage" && body.has("blocks"),
  );
  const blocks = card?.body.get("blocks") ?? "[]";
  const value = /"value":"((?:[^"\\]|\\.)*)"/.exec(blocks)?.[1] ?? "";
  return { team, name, stub, model, blocks, value: JSON.parse(`"${value}"`) as string };
}

async function press(team: WorkspaceId, user: string, value: string, option = 0) {
  const payload = {
    type: "block_actions",
    team: { id: team },
    user: { id: user },
    trigger_id: "1.2.3",
    actions: [{ action_id: `question:${String(option)}`, value }],
    container: { channel_id: "C123", message_ts: "1700000000.000001" },
  };
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const headers = await signSlackRequest(
    body,
    "fixture-signing-secret",
    Math.floor(Date.now() / 1_000),
  );
  headers.set("content-type", "application/x-www-form-urlencoded");
  const send = vi.fn<Queue["send"]>().mockResolvedValue({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  });
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://carl.example.test/slack/interactivity", {
      method: "POST",
      body,
      headers,
    }),
    { ...env, CARL_JOBS: { send, sendBatch: vi.fn<Queue["sendBatch"]>() } },
    context,
  );
  await waitOnExecutionContext(context);
  if (send.mock.calls[0]) await deliver(answerJob.parse(send.mock.calls[0][0]));
  return response;
}

const updates = () => requests.filter(({ method }) => method === "chat.update");
const lastPrompt = (model: FakeLanguageModel) => JSON.stringify(model.doStreamCalls.at(-1)?.prompt);

it("asks with plain-text buttons and takes one press from the member who asked", async () => {
  const { team, model, blocks, value } = await asked();
  expect(model.doStreamCalls).toHaveLength(1);
  expect(blocks).toContain("question:0");
  expect(blocks).toContain("question:1");
  // Model-written text is only ever plain text, so it can't mention anyone.
  expect(blocks).not.toContain('"mrkdwn"');

  await press(team, "U_other", value);
  expect(model.doStreamCalls).toHaveLength(1);
  expect(requests.some(({ method }) => method === "chat.postEphemeral")).toBe(true);
  expect(updates()).toHaveLength(0);

  await press(team, "U_asker", value, 1);
  expect(model.doStreamCalls).toHaveLength(2);
  expect(lastPrompt(model)).toContain("Chosen: Friday");
  expect(updates()).toHaveLength(1);
  expect(updates()[0]?.body.get("blocks")).not.toContain("question:");
  expect(updates()[0]?.body.get("blocks")).toContain("<@U_asker> chose:");

  // A second press does nothing.
  await press(team, "U_asker", value, 0);
  expect(model.doStreamCalls).toHaveLength(2);
  expect(updates()).toHaveLength(1);
});

it("closes the buttons when the member types an answer instead", async () => {
  const { team, model, value } = await asked();
  await deliver(message(team, "U_asker", "Wednesday", "1700000001.000001"));
  expect(model.doStreamCalls).toHaveLength(2);
  expect(updates()).toHaveLength(1);
  expect(updates()[0]?.body.get("blocks")).not.toContain("chose:");
  await press(team, "U_asker", value);
  expect(model.doStreamCalls).toHaveLength(2);
});

it("ignores a late press and removes the buttons", async () => {
  const { team, stub, model, value } = await asked();
  await runInDurableObject(stub, (_agent, { storage }) => {
    storage.sql.exec("UPDATE questions SET expires_at = 1");
  });
  await press(team, "U_asker", value);
  expect(model.doStreamCalls).toHaveLength(1);
  expect(updates()).toHaveLength(1);
  expect(updates()[0]?.body.get("blocks")).not.toContain("question:");
});

it.each(["a guest", "a member who can't use Carl"])("ignores a press from %s", async (who) => {
  const { team, model, value } = await asked();
  if (who === "a guest") guest = "U_asker";
  else {
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    await workspace.setChosenMembers({ workspaceId: team, setBy: admin, members: [admin] });
  }
  await press(team, "U_asker", value);
  expect(model.doStreamCalls).toHaveLength(1);
  expect(updates()).toHaveLength(0);
});

it("refuses a press that names another workspace's thread", async () => {
  const { value, model } = await asked();
  const response = await press(workspaceId.parse("T_ELSEWHERE"), "U_asker", value);
  expect(response.status).toBe(400);
  expect(model.doStreamCalls).toHaveLength(1);
});

it("still asks for approval before a write that a button answer leads to", async () => {
  const input = JSON.stringify({ fact: "The review is on Friday." });
  const { team, value } = await asked({ toolName: "remember", input });
  await press(team, "U_asker", value, 1);
  const cards = requests.map(({ body }) => body.get("blocks") ?? "");
  expect(cards.some((blocks) => blocks.includes("approval:approve"))).toBe(true);
});

const stopped = () =>
  requests.filter(({ body }) => body.get("text")?.startsWith("I stopped before"));

it("tells the member once when the run of their press was killed", async () => {
  const { team, stub, model, value } = await asked();
  const { id } = JSON.parse(value) as { id: string };
  // What a killed run leaves behind: the press is claimed and its run never ended.
  await runInDurableObject(stub, (_agent, { storage }) => {
    storage.sql.exec("UPDATE questions SET open = 0, running = 1 WHERE id = ?", id);
  });
  await press(team, "U_asker", value, 1);
  expect(stopped()).toHaveLength(1);
  await press(team, "U_asker", value, 1);
  expect(stopped()).toHaveLength(1);
  expect(model.doStreamCalls).toHaveLength(1);
});

it("does nothing when a finished press is delivered again", async () => {
  const { team, model, value } = await asked();
  await press(team, "U_asker", value, 1);
  const before = requests.filter(({ method }) => method.startsWith("chat.")).length;
  await press(team, "U_asker", value, 1);
  expect(model.doStreamCalls).toHaveLength(2);
  expect(stopped()).toHaveLength(0);
  expect(requests.filter(({ method }) => method.startsWith("chat."))).toHaveLength(before);
});

it("tells the member when the run of their press throws", async () => {
  const { team, stub, value } = await asked();
  const run = vi.fn(() => Promise.reject(new Error("boom")));
  await runInDurableObject(stub, (agent) => {
    Object.defineProperty(agent, "executeTask", { value: run });
  });
  await press(team, "U_asker", value, 1);
  expect(stopped()).toHaveLength(1);
  await press(team, "U_asker", value, 1);
  expect(stopped()).toHaveLength(1);
  expect(run).toHaveBeenCalledOnce();
});
