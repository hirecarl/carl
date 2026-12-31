import { toBase64 } from "../src/media/base64.js";
import { memberId, taskId, workspaceId } from "@carl/core";
import type { ModelKeyProvider } from "@carl/core";
import { FakeLanguageModel, slackMention } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { simulateReadableStream } from "ai";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { threadAgentName } from "../src/job.js";
import type { MessageJob } from "../src/job.js";
import { ThreadMedia, mediaRetentionMs } from "../src/media/store.js";
import { wireThread } from "../src/wiring/thread.js";
import { slackFileUpload } from "./fixtures/slack-file-upload.js";

const network = setupNetwork();
beforeAll(() => {
  network.enable();
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 9, 9]);

function slack() {
  const upload = slackFileUpload();
  network.use(
    ...upload.handlers,
    http.post<{ method: string }>("https://slack.com/api/:method", ({ params }) => {
      const { ts, text, user } = slackMention.event;
      const answers: Record<string, object> = {
        "auth.test": { user_id: "U_carl", bot_id: "B_carl" },
        "conversations.replies": { messages: [{ ts, text, user }] },
        "conversations.history": { messages: [] },
        "users.info": { user: { id: user } },
        "chat.startStream": { ts: "1700000000.000002" },
        "chat.postMessage": { ts: "1700000000.000003" },
        "chat.getPermalink": { permalink: "https://example.slack.com/archives/thread" },
      };
      return HttpResponse.json({ ok: true, ...answers[params.method] });
    }),
    http.all("*", () => HttpResponse.error()),
  );
  return upload;
}

const usage = {
  inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};

/** Calls create_image once, then answers. An edit names the image listed in the prompt. */
function imageModel() {
  return new FakeLanguageModel({
    doStream: ({ prompt }) => {
      const done = prompt.some((message) => message.role === "tool");
      const listed = /\\"id\\":\\"([a-f0-9]{32})/.exec(JSON.stringify(prompt))?.[1];
      return Promise.resolve({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...(done
              ? [
                  { type: "text-start" as const, id: "text" },
                  { type: "text-delta" as const, id: "text", delta: "Here it is." },
                  { type: "text-end" as const, id: "text" },
                ]
              : [
                  {
                    type: "tool-call" as const,
                    toolCallId: "call-1",
                    toolName: "create_image",
                    input: JSON.stringify({
                      prompt: listed ? "make the background blue" : "a red bike",
                      ...(listed && { edit: listed }),
                    }),
                  },
                ]),
            {
              type: "finish" as const,
              finishReason: {
                unified: done ? ("stop" as const) : ("tool-calls" as const),
                raw: undefined,
              },
              usage,
            },
          ],
        }),
      });
    },
  });
}

function job(eventId: string, messageTs: string, text: string): MessageJob {
  return {
    kind: "message",
    eventId,
    retryNum: 0,
    message: {
      eventId,
      workspaceId: workspaceId.parse("T_MEDIA"),
      channelId: "C_MEDIA",
      threadTs: "200.001",
      messageTs,
      userId: memberId.parse(slackMention.event.user),
      trigger: "follow-up",
      text,
    },
  };
}

it("makes an image in a thread, then edits that image, and charges both", async () => {
  const { upload, complete } = slack();
  const google = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: "image/jpeg",
                    data: toBase64(jpeg),
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1_120 },
      }),
    ),
  );
  const first = job("Ev_media_1", "200.002", "draw a red bike");
  const stub = await getAgentByName(env.THREAD_AGENT, threadAgentName(first.message));
  const model = imageModel();
  const models: ModelKeyProvider = {
    resolve: (_workspace, spec) => Promise.resolve({ model, spec }),
  };
  await runInDurableObject(stub, async (agent, state) => {
    await state.storage.put("engaged", true);
    Object.defineProperty(agent, "wireTask", {
      value: ((bindings, workspace) =>
        wireThread({ ...bindings, GOOGLE_GENERATIVE_AI_API_KEY: "fixture" }, workspace, {
          models,
          modelFetch: google,
        })) satisfies typeof wireThread,
    });
  });

  await stub.run(first);
  await stub.run(job("Ev_media_2", "200.003", "make the background blue"));

  expect(google).toHaveBeenCalledTimes(2);
  const edit = google.mock.calls[1]?.[1]?.body;
  expect(edit).toContain(toBase64(jpeg));
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload).toHaveBeenLastCalledWith(jpeg, "image/jpeg");
  expect(complete).toHaveBeenCalledTimes(2);

  const workspace = await getAgentByName(env.WORKSPACE_AGENT, "T_MEDIA");
  await runInDurableObject(workspace, (_agent, state) => {
    const rows = state.storage.sql
      .exec(
        "SELECT task_id AS task FROM ledger_entries WHERE kind = 'settle' AND model_spec LIKE '%nano-banana%'",
      )
      .toArray();
    expect(rows.map(({ task }) => task)).toEqual([taskId.parse("Ev_media_1"), "Ev_media_2"]);
  });
});

it("keeps files for a week, hides private images from others and bounds a thread's storage", async () => {
  const stub = await getAgentByName(env.THREAD_AGENT, "T_MEDIA:C_STORE:1.0");
  await runInDurableObject(stub, async (_agent, state) => {
    let now = 1_000;
    const saved = vi.fn(() => Promise.resolve());
    const store = new ThreadMedia(state.storage.sql, saved, () => now);
    const task = taskId.parse("Ev_store");
    const owner = memberId.parse("U_owner");
    const other = memberId.parse("U_other");
    // Larger than one stored chunk.
    const bytes = new Uint8Array(2 * 1024 * 1024 + 5).map((_, index) => index % 251);
    const output = { filename: "image-a.jpg", title: "t", mimeType: "image/jpeg", bytes };

    const interrupted = await store.start({ taskId: task, kind: "speech", member: owner });
    const id = await store.start({ taskId: task, kind: "image", member: owner });
    await store.finish(id, { status: "done", message: "ok", output, label: "bike", private: true });
    expect(saved).toHaveBeenCalledOnce();

    await expect(store.earlier(task)).resolves.toEqual([
      { kind: "speech", status: "started", message: "", output: undefined },
      { kind: "image", status: "done", message: "ok", output },
    ]);
    expect(interrupted).not.toBe(id);
    await expect(store.images(owner)).resolves.toMatchObject([{ id, label: "bike" }]);
    await expect(store.images(other)).resolves.toEqual([]);
    await expect(store.image(id, other)).resolves.toBeUndefined();
    await expect(store.image(id, owner)).resolves.toEqual({ mimeType: "image/jpeg", bytes });

    for (let index = 0; index < 10; index++) {
      now++;
      const next = await store.start({ taskId: task, kind: "image", member: owner });
      await store.finish(next, {
        status: "done",
        message: "ok",
        output: { ...output, bytes: jpeg },
      });
    }
    await expect(store.image(id, owner)).resolves.toBeUndefined();
    await expect(store.images(other)).resolves.toHaveLength(10);

    now += mediaRetentionMs + 1;
    store.expire();
    await expect(store.earlier(task)).resolves.toEqual([]);
    expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM media_chunks").one()).toEqual({
      n: 0,
    });
  });
});
