import { jobLimits, memberId, microUsd, taskId } from "@carl/core";
import type { ModelKeyProvider } from "@carl/core";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { FakeLanguageModel } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { simulateReadableStream } from "ai";
import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { scheduleJob, threadAgentName } from "../src/job.js";
import { wireThread } from "../src/wiring/thread.js";
import {
  admin,
  channel,
  createScheduleFixture,
  creator,
  deliver,
  parent,
  post,
  storedRows,
} from "./fixtures/schedule.js";
import type { Fixture } from "./fixtures/schedule.js";

const network = setupNetwork();
const posts: { channel: string; text: string }[] = [];
const other = memberId.parse("U_OTHER");
const dm = "D_PRIVATE";
const day = 24 * 60 * 60_000;
let installations: D1SlackInstallations | undefined;

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

beforeAll(async () => {
  if (env.DB) {
    if (!env.TEST_MIGRATIONS) throw new Error("Hosted tests need D1 migrations");
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    installations = new D1SlackInstallations(
      env.DB,
      await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY),
    );
  }
  network.enable();
});
beforeEach(() => {
  posts.length = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      if (method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl" });
      const body = await request.formData();
      const user = body.get("user");
      switch (method) {
        case "users.info":
          return HttpResponse.json({
            ok: true,
            user: { id: user, tz: "Europe/London", is_admin: user === admin },
          });
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: dm } });
        case "conversations.replies":
          return HttpResponse.json({ ok: true, messages: [] });
        case "chat.postMessage":
          posts.push({ channel: textOf(body.get("channel")), text: textOf(body.get("text")) });
          return HttpResponse.json({ ok: true, ts: "1700000001.000002" });
        case "chat.startStream":
          return HttpResponse.json({ ok: true, ts: "1700000001.000002" });
        case "chat.getPermalink":
          return HttpResponse.json({ ok: true, permalink: "https://example.slack.com/p1" });
        default:
          return HttpResponse.json({ ok: true });
      }
    }),
    http.all("*", () => HttpResponse.error()),
  );
});
afterEach(() => {
  network.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => {
  network.disable();
});

type StreamPart =
  Awaited<ReturnType<FakeLanguageModel["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;
const usage = {
  inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};
const reply = (text: string): StreamPart[] => [
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: text },
  { type: "text-end", id: "text" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
];
const toolCall = (toolName: string, input: object): StreamPart[] => [
  { type: "tool-call", toolCallId: `call-${toolName}`, toolName, input: JSON.stringify(input) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
];
const update = (change: object) => [toolCall("update_job", change), reply("Report.")];

/** Each script entry answers one model step in the job's thread. The last one repeats. */
async function script(f: Fixture, ...steps: StreamPart[][]) {
  let calls = 0;
  const model = new FakeLanguageModel({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: steps[Math.min(calls++, steps.length - 1)] ?? [],
        }),
      }),
  });
  const resolve: ModelKeyProvider["resolve"] = (_team, spec) => Promise.resolve({ model, spec });
  const name = threadAgentName({ workspaceId: f.team, channelId: channel, threadTs: parent });
  await runInDurableObject(await getAgentByName(env.THREAD_AGENT, name), (agent) => {
    const wire: typeof wireThread = (bindings, team) =>
      wireThread(bindings, team, { models: { resolve } });
    Object.defineProperty(agent, "wireTask", { value: wire, configurable: true });
  });
  return model;
}

const fixture = (name: string) => createScheduleFixture(`job-${name}`, installations);
const draft = {
  goal: "Collect <every> supplier price",
  doneWhen: "All ten prices are in the list",
  plan: ["List the suppliers", "Ask for prices"],
  rhythm: "every 4 hours",
  capUsd: 5,
};
const planNow = (...statuses: string[]) =>
  draft.plan.map((step, index) => ({ step, status: statuses[index] ?? "todo" }));
const lastPost = () => posts.at(-1)?.text ?? "";

async function draftJob(f: Fixture, input: object = {}) {
  await script(f, toolCall("create_job", { ...draft, ...input }), reply("Please confirm."));
  const text = "please work on supplier prices this month";
  const jobs = await storedRows(f, "SELECT id FROM schedules");
  await post(f.team, jobs.length ? { text, thread: parent } : { text, ts: parent });
}

const queued = (f: Fixture) => {
  const run = f.queue.send.mock.lastCall?.[0];
  return scheduleJob.parse(run);
};

/** A confirmed job. Its first check-in is queued and has not run. */
async function startJob(f: Fixture, input: object = {}) {
  await draftJob(f, input);
  await post(f.team, { text: "confirm", thread: parent, mention: false });
  expect(lastPost()).toContain("Started job");
  return queued(f);
}

let deliveries = 0;
const run = (job: ReturnType<typeof queued>) => deliver(job, `job-${String(++deliveries)}`);

async function state(f: Fixture, id: string) {
  const view = await f.workspace.jobStatus({ workspaceId: f.team, scheduleId: id });
  if (!view) throw new Error("No such job");
  return view;
}

async function row(f: Fixture, id: string) {
  const [found] = await storedRows(f, "SELECT * FROM schedules WHERE id = ?", id);
  if (!found) throw new Error("No such row");
  return found;
}

/** Fires the armed timer. Returns the check-in it queued, if any. */
async function fire(f: Fixture, id: string) {
  const occurrence = Number((await row(f, id)).next_fire_at);
  f.queue.send.mockClear();
  await f.workspace.fireJob({ scheduleId: id, occurrence });
  return f.queue.send.mock.calls.length ? queued(f) : undefined;
}

async function fireAndRun(f: Fixture, id: string) {
  const job = await fire(f, id);
  if (!job) throw new Error("No check-in was queued");
  await run(job);
}

const runCount = async (f: Fixture, id: string) =>
  (await storedRows(f, "SELECT occurrence FROM schedule_runs WHERE schedule_id = ?", id)).length;

it("drafts a job, starts nothing before confirm and keeps small state between check-ins", async () => {
  const f = await fixture("loop");
  await draftJob(f);
  const preview = posts.find(({ text }) => text.includes("Job draft"))?.text;
  expect(preview).toContain("Collect &lt;every&gt; supplier price");
  expect(preview).toContain("$5.00 in total");
  expect(preview).toContain("Every 4 hours");
  expect(f.queue.send).not.toHaveBeenCalled();
  expect(await storedRows(f, "SELECT id FROM schedules")).toEqual([]);

  await post(f.team, { text: "confirm", thread: parent, user: other, mention: false });
  expect(await storedRows(f, "SELECT id FROM schedules")).toEqual([]);
  await post(f.team, { text: "confirm", thread: parent, mention: false });
  const first = queued(f);
  const id = first.scheduleId;
  // A deployment without jobs reads a schedule that has no timer of its own.
  expect(await row(f, id)).toMatchObject({ rule: '{"kind":"webhook"}', cadence: null });

  await script(f, ...update({ plan: planNow("done", "doing"), notes: "Ten suppliers found" }));
  await run(first);
  expect(await state(f, id)).toMatchObject({
    notes: "Ten suppliers found",
    job: { plan: planNow("done", "doing"), idle: 0 },
  });

  const model = await script(f, ...update({ plan: planNow("done", "done"), finished: true }));
  await fireAndRun(f, id);
  const prompt = JSON.stringify(model.doStreamCalls[0]?.prompt);
  expect(prompt).toContain("Ten suppliers found");
  expect(prompt).not.toContain("Report.");
  expect((await state(f, id)).status).toBe("done");
  expect(posts.some(({ text }) => text.includes("the goal is met"))).toBe(true);
  expect(await fire(f, id)).toBeUndefined();
});

it("waits for the owner's answer, which needs no mention, and gives it to the next check-in", async () => {
  const f = await fixture("answer");
  const first = await startJob(f);
  const id = first.scheduleId;
  await script(f, ...update({ question: "Which currency?" }));
  await run(first);
  expect(lastPost()).toContain(`<@${creator}> Job \`${id}\` needs your answer: Which currency?`);
  expect(await fire(f, id)).toBeUndefined();

  // Someone else in the thread can't answer for the owner.
  await script(f, reply("Hello."));
  await post(f.team, { text: "Use yen", thread: parent, user: other, mention: false });
  expect((await state(f, id)).job.answer).toBeNull();

  await post(f.team, { text: "Use euros", thread: parent, mention: false });
  expect(lastPost()).toContain(`Carl goes on with job \`${id}\``);
  const next = queued(f);
  const model = await script(f, ...update({ plan: planNow("doing") }));
  await run(next);
  expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain("Use euros");
  expect((await state(f, id)).job).toMatchObject({ question: null, answer: null });
});

it("runs a check-in once when its timer fires twice or its message is delivered twice", async () => {
  const f = await fixture("duplicate");
  const first = await startJob(f);
  const id = first.scheduleId;
  const model = await script(f, ...update({ plan: planNow("doing") }));
  await run(first);
  await run(first);
  expect(model.doStreamCalls).toHaveLength(2);

  const occurrence = Number((await row(f, id)).next_fire_at);
  await f.workspace.fireJob({ scheduleId: id, occurrence });
  await f.workspace.fireJob({ scheduleId: id, occurrence });
  expect(await runCount(f, id)).toBe(2);
});

it("goes on after a crash between two check-ins, also when its timer was lost", async () => {
  const f = await fixture("crash");
  const first = await startJob(f);
  const id = first.scheduleId;
  await script(f, ...update({ plan: planNow("done"), notes: "Saved before the crash" }));
  await run(first);
  // The platform lost the timer, and its time has long passed.
  await storedRows(f, "UPDATE schedules SET next_fire_at = ? WHERE id = ?", Date.now() - day, id);
  await f.workspace.cleanupClaims();
  expect(Number((await row(f, id)).next_fire_at)).toBeGreaterThan(Date.now());
  const model = await script(f, ...update({ plan: planNow("done", "doing") }));
  await fireAndRun(f, id);
  expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain("Saved before the crash");
  expect(await runCount(f, id)).toBe(2);
});

it("pauses after check-ins without progress, says why and starts a fresh count on resume", async () => {
  const f = await fixture("idle");
  const first = await startJob(f);
  const id = first.scheduleId;
  await script(f, reply("Nothing changed."));
  await run(first);
  for (let count = 2; count < jobLimits.idleRuns; count++) await fireAndRun(f, id);
  expect((await state(f, id)).status).toBe("active");
  await fireAndRun(f, id);
  expect((await state(f, id)).status).toBe("paused");
  expect(lastPost()).toContain("made no progress");
  expect(await row(f, id)).toMatchObject({ next_fire_at: null, timer_id: null });
  await post(f.team, { text: `job resume ${id}`, thread: parent });
  expect(await state(f, id)).toMatchObject({ status: "active", job: { idle: 0, stopped: null } });
});

it("stops at its cap and holds nothing after the refusal", async () => {
  const f = await fixture("cap");
  const first = await startJob(f);
  const id = first.scheduleId;
  const spend = (amount: number, task = `schedule:${id}:1`) =>
    f.workspace.reserve({
      workspaceId: f.team,
      memberId: creator,
      taskId: taskId.parse(task),
      kind: "model",
      maxCost: microUsd(amount),
    });
  await storedRows(f, "UPDATE schedules SET job = json_set(job, '$.cap', 10000) WHERE id = ?", id);
  // Two steps at once fit alone, but not together.
  const results = await Promise.all([spend(6_000), spend(6_000, `schedule:${id}:2`)]);
  expect(results.map(({ kind }) => kind).toSorted()).toEqual(["job_limit", "reserved"]);
  // Another task of the same member isn't held back.
  expect((await spend(6_000, "Ev_other")).kind).toBe("reserved");

  const reserved = results.find(({ kind }) => kind === "reserved");
  if (reserved?.kind !== "reserved") throw new Error("Nothing was reserved");
  await f.workspace.settle(reserved.reservation.id, microUsd(6_000));
  const model = await script(f, reply("Never said"));
  await run(first);
  expect(model.doStreamCalls).toHaveLength(0);
  const { status, job, budget } = await state(f, id);
  expect({ status, budget }).toEqual({
    status: "paused",
    budget: env.DB ? "$0.0066 of the $0.01 cap" : "$0.006 of the $0.01 cap",
  });
  expect(job.stopped).toContain("cap");
  expect(lastPost()).toContain(`Paused job \`${id}\``);
  await post(f.team, { text: `job ${id} cap $20`, thread: parent });
  expect((await state(f, id)).job.cap).toBe(20_000_000);
});

it("ends at its end date after the last check-in, and says so", async () => {
  const f = await fixture("end");
  const first = await startJob(f);
  const id = first.scheduleId;
  await script(f, ...update({ plan: planNow("doing") }));
  await run(first);
  const { next_fire_at: next } = await row(f, id);
  await storedRows(f, "UPDATE schedules SET end_at = ? WHERE id = ?", Number(next) + 1_000, id);
  const model = await script(f, ...update({ plan: planNow("done", "doing") }));
  await fireAndRun(f, id);
  expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain("last check-in");
  expect((await state(f, id)).status).toBe("done");
  expect(lastPost()).toContain("It reached its end date");
});

it("tells the owner when the end date passes while it waits for an answer", async () => {
  const f = await fixture("end-waiting");
  const first = await startJob(f);
  const id = first.scheduleId;
  await script(f, ...update({ question: "Which currency?" }));
  await run(first);
  const { next_fire_at: next } = await row(f, id);
  await storedRows(f, "UPDATE schedules SET end_at = ? WHERE id = ?", Number(next) + 1_000, id);
  expect(await fire(f, id)).toBeUndefined();
  expect((await state(f, id)).status).toBe("done");
  await vi.waitFor(() => {
    expect(posts.at(-1)).toMatchObject({ channel: dm });
    expect(lastPost()).toContain("while it waited for you");
  });
});

it("starts no check-in for an owner who may no longer use Carl", async () => {
  const f = await fixture("access");
  const first = await startJob(f);
  await runInDurableObject(f.workspace, (agent) => {
    Object.defineProperty(agent, "mayUseCarl", { value: () => Promise.resolve(false) });
  });
  const model = await script(f, reply("Never said"));
  await run(first);
  expect(model.doStreamCalls).toHaveLength(0);
  const { status, job } = await state(f, first.scheduleId);
  expect(status).toBe("paused");
  expect(job.stopped).toContain("may no longer use Carl");
});

it("keeps jobs apart between members and workspaces", async () => {
  const f = await fixture("isolation");
  const g = await fixture("isolation-other");
  const { scheduleId: id } = await startJob(f);
  const before = await row(f, id);
  const scope = { scheduleId: id, memberId: other, edit: { kind: "cap", cap: 9_000_000 } } as const;
  await expect(
    f.workspace.changeJob({ ...scope, workspaceId: f.team, orgId: f.org }),
  ).resolves.toBe("forbidden");
  await expect(
    g.workspace.changeJob({ ...scope, memberId: creator, workspaceId: g.team, orgId: g.org }),
  ).resolves.toBe("missing");
  await expect(
    g.workspace.jobStatus({ workspaceId: g.team, scheduleId: id }),
  ).resolves.toBeUndefined();
  // The Durable Object refuses a request that names another workspace.
  await expect(
    runInDurableObject(g.workspace, (agent) =>
      (async () => agent.jobStatus({ workspaceId: f.team, scheduleId: id }))(),
    ),
  ).rejects.toThrow();

  // The plan shows in the job's channel and to its owner in a DM, but not to an admin elsewhere.
  await post(f.team, { text: `job ${id}`, thread: parent, user: other });
  expect(lastPost()).toContain("List the suppliers");
  await post(f.team, { text: `job ${id}`, dm: true });
  expect(lastPost()).toContain("List the suppliers");
  await post(f.team, { text: `job ${id}`, dm: true, user: admin });
  expect(lastPost()).toContain(id);
  expect(lastPost()).not.toContain("List the suppliers");

  await post(f.team, { text: `job end ${id}`, thread: parent, user: other });
  expect(lastPost()).toContain("Only the member who started this job");
  // Schedule commands treat a job as missing, and the two lists stay apart.
  await post(f.team, { text: `schedule ${id} handover <@${admin}>`, thread: parent });
  expect(lastPost()).toContain("couldn't find");
  await post(f.team, { text: "schedules", thread: parent });
  expect(lastPost()).toBe("There are no saved schedules.");
  expect(await row(f, id)).toEqual(before);

  await post(f.team, { text: `job end ${id}`, thread: parent, user: admin });
  expect(lastPost()).toContain("Ended job");
  expect((await state(f, id)).status).toBe("deleted");
});

it("limits open jobs per member", async () => {
  const f = await fixture("limit");
  for (let count = 0; count < jobLimits.perMember; count++) await startJob(f);
  const model = await script(f, toolCall("create_job", draft), reply("Too many."));
  await post(f.team, { text: "please work on another goal", thread: parent });
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("You already have 3 open jobs");
});
