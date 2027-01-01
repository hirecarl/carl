import { formatLocal, mcpPresets, memberId, orgId } from "@carl/core";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { setupNetwork } from "@msw/cloudflare";
import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { carlCommands } from "../src/carl-commands.js";
import { McpStore } from "../src/mcp/store.js";
import type { NewSchedule } from "../src/schedule-records.js";
import { wireThread } from "../src/wiring/thread.js";
import {
  admin,
  channel,
  createScheduleFixture,
  creator,
  parent,
  post,
  readTimer,
  storedRows,
} from "./fixtures/schedule.js";
import type { Fixture } from "./fixtures/schedule.js";

const network = setupNetwork();
const guest = memberId.parse("U_GUEST");
const dm = "D_SCHEDULE";
const haiku = "claude-haiku-5-5";
const linear = "c_aaaaaaaa";
const week = { kind: "weekly", days: [1], time: "09:00" } satisfies NewSchedule["rule"];
const now = Date.parse("2027-01-04T12:05:00Z");
let installations: D1SlackInstallations | undefined;
let team: string;
const posts: FormData[] = [];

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
  vi.spyOn(Date, "now").mockReturnValue(now);
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      if (params.method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl", team_id: team });
      const body = await request.formData();
      const user = body.get("user");
      switch (params.method) {
        case "users.info":
          return HttpResponse.json({
            ok: true,
            user: {
              id: user,
              team_id: team,
              deleted: false,
              is_bot: false,
              is_admin: user === admin,
              tz: "Europe/London",
            },
          });
        case "conversations.info":
          return HttpResponse.json({
            ok: true,
            channel: {
              id: body.get("channel"),
              context_team_id: team,
              is_channel: true,
              is_private: false,
              is_archived: false,
              is_shared: false,
              is_member: true,
            },
          });
        case "conversations.members":
          return HttpResponse.json({ ok: true, members: [creator, admin, guest] });
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: "D_PRIVATE" } });
        case "chat.postMessage":
          posts.push(body);
          return HttpResponse.json({ ok: true, ts: "1700000001.000002" });
        case "conversations.replies":
        case "conversations.history":
          return HttpResponse.json({ ok: true, messages: [] });
        case "assistant.threads.setStatus":
          return HttpResponse.json({ ok: true });
        default:
          return HttpResponse.json({ ok: false, error: "unexpected_fixture_call" });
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

async function fixture(name: string) {
  const f = await createScheduleFixture(`edit-${name}`, installations);
  team = f.team;
  return f;
}

function scope(f: Fixture) {
  return { workspaceId: f.team, orgId: f.org, memberId: creator };
}

async function saved(f: Fixture, changes: Partial<NewSchedule> = {}) {
  const result = await f.workspace.createSchedule({
    ...scope(f),
    channelId: channel,
    tz: "Europe/London",
    rule: week,
    prompt: "Write the old digest",
    ...changes,
  });
  if (result.kind !== "saved") throw new Error(`Schedule setup failed: ${result.kind}`);
  return result.schedule;
}

async function command(
  f: Fixture,
  text: string,
  options: { dm?: boolean; user?: string; thread?: string } = {},
) {
  await post(f.team, { thread: parent, ...options, text });
  return posts.at(-1)?.get("text");
}

async function schedule(f: Fixture, id: string) {
  const record = (await f.list()).find((row) => row.id === id);
  if (!record) throw new Error("Missing schedule");
  return record;
}

function timers(f: Fixture) {
  return runInDurableObject(f.workspace, async (agent) =>
    (await agent.listSchedules()).filter(
      ({ callback }) => callback === "fireSchedule" || callback === "fireCadence",
    ),
  );
}

async function addLinear(f: Fixture) {
  await runInDurableObject(f.workspace, (_agent, state) => {
    new McpStore(state.storage).create({
      id: linear,
      workspace_id: f.team,
      org_id: f.org ?? null,
      name: mcpPresets.linear.name,
      preset: "linear",
      url: mcpPresets.linear.url,
      auth: "oauth",
      visibility: "private",
      owner_member_id: creator,
      status: "active",
      sdk_server_id: linear,
      origin_channel: channel,
      origin_thread_ts: parent,
    });
  });
}

it("previews only the new task and preserves history, notes, followers and the webhook", async () => {
  const f = await fixture("task");
  const original = await saved(f);
  const { id } = original;
  const change = { ...scope(f), scheduleId: id };
  await f.workspace.saveScheduleNotes({ ...change, notes: "Remember the last total." });
  await f.workspace.recordScheduleTest({ ...change, occurrence: now, outcome: "done", cost: 250 });
  await expect(
    f.workspace.changeScheduleFollow({ ...change, memberId: guest, action: "follow" }),
  ).resolves.toContain("Following schedule");
  const link = await f.workspace.changeScheduleWebhook({
    ...change,
    isAdmin: false,
    action: "create",
  });
  if (link.kind !== "created") throw new Error("Missing webhook");
  const history = await storedRows(f, "SELECT * FROM schedule_history WHERE schedule_id = ?", id);

  const request = `ScHeDuLe ${id.toUpperCase()} TaSk: Write the NEW Digest <daily> & send it`;
  const preview = await command(f, request);
  expect(preview).toContain("Write the NEW Digest &lt;daily&gt; &amp; send it");
  expect(preview).not.toContain(original.prompt);
  expect(preview).toContain("Estimated cost");
  expect(preview).toContain("Reply `confirm` in this thread to save it, or `cancel`.");
  expect(await command(f, "cancel")).toBe("Schedule draft cancelled.");
  expect((await schedule(f, id)).prompt).toBe(original.prompt);
  expect(await command(f, request)).toBe(preview);
  expect(await command(f, "confirm")).toContain(`schedule run ${id}`);
  expect(await schedule(f, id)).toEqual({
    ...original,
    webhook: true,
    followerCount: 1,
    prompt: "Write the NEW Digest <daily> & send it",
    notes: "Remember the last total.",
  });
  expect(await storedRows(f, "SELECT * FROM schedule_history WHERE schedule_id = ?", id)).toEqual(
    history,
  );
  expect(
    await storedRows(
      f,
      "SELECT detail FROM audit_events WHERE json_extract(detail, '$.action') = 'changed'",
    ),
  ).toEqual([{ detail: JSON.stringify({ kind: "schedule", action: "changed", id }) }]);
  expect(f.queue.send).not.toHaveBeenCalled();
  expect(
    await f.workspace.acceptScheduleWebhook({ ...change, secret: link.secret, payload: "{}" }),
  ).toEqual({ kind: "accepted" });
  expect(await command(f, request)).toBe("Nothing changes.");
  expect(await command(f, "confirm")).toContain("don't have an open schedule draft");
});

it("edits and resets a pinned model, with cancel and no timer changes", async () => {
  const f = await fixture("model");
  const original = await saved(f, { rule: { kind: "interval", minutes: 20 } });
  const { id } = original;
  const request = `schedule ${id} MODEL ${haiku}`;
  const preview = await command(f, request);
  expect(preview).toContain(`Workspace default → \`anthropic:${haiku}\``);
  expect(preview).toContain("up to 72 runs and posts a day");
  expect(preview).not.toContain(original.prompt);
  expect(await command(f, "cancel")).toContain("cancelled");
  expect((await schedule(f, id)).model).toBeNull();
  await command(f, request);
  await command(f, "confirm");
  expect(await schedule(f, id)).toEqual({
    ...original,
    followerCount: 0,
    model: { provider: "anthropic", id: haiku },
  });
  expect(await command(f, `schedule ${id} model default`)).toContain("→ Workspace default");
  await command(f, "confirm");
  expect(await schedule(f, id)).toEqual({ ...original, followerCount: 0 });
  expect(await timers(f)).toMatchObject([{ id: original.timerId, callback: "fireCadence" }]);
});

it("cancels a time edit, then switches between weekly and interval callbacks", async () => {
  const f = await fixture("callbacks");
  const original = await saved(f, { tz: "America/New_York" });
  const { id } = original;
  const toInterval = `schedule ${id} Time every 30 minutes`;
  const preview = await command(f, toInterval);
  expect(preview).toContain("Every Monday at 09:00 → Every 30 minutes");
  expect(preview).toContain(
    `Next run ${formatLocal(Date.parse("2027-01-04T12:30:00Z"), original.tz)}`,
  );
  expect(preview).toContain("up to 48 runs and posts a day");
  expect(await command(f, "cancel")).toContain("cancelled");
  expect((await schedule(f, id)).timerId).toBe(original.timerId);
  await command(f, toInterval);
  await command(f, "confirm");
  const interval = await schedule(f, id);
  expect(interval.rule).toEqual({ kind: "interval", minutes: 30 });
  expect(await timers(f)).toMatchObject([{ id: interval.timerId, callback: "fireCadence" }]);
  if (!original.timerId) throw new Error("Missing old timer");
  expect(await readTimer(f, original.timerId)).toBeUndefined();
  expect(await storedRows(f, "SELECT rule, cadence FROM schedules WHERE id = ?", id)).toEqual([
    {
      rule: '{"kind":"webhook"}',
      cadence: '{"kind":"interval","minutes":30}',
    },
  ]);
  await command(f, `schedule ${id} TIME : every Friday at 16:00`);
  await command(f, "confirm");
  const weekly = await schedule(f, id);
  expect(weekly.rule).toEqual({ kind: "weekly", days: [5], time: "16:00" });
  expect(weekly.nextFireAt).toBe(Date.parse("2027-01-08T21:00:00Z"));
  expect(await timers(f)).toMatchObject([{ id: weekly.timerId, callback: "fireSchedule" }]);
  expect(await storedRows(f, "SELECT cadence FROM schedules WHERE id = ?", id)).toEqual([
    { cadence: null },
  ]);
});

it("refuses admins and other members, with no cross-org or deleted schedule details", async () => {
  const f = await fixture("permissions");
  const { id } = await saved(f);
  const request = `schedule ${id} task Try this task`;
  expect(await command(f, request, { user: admin })).toContain(`schedule ${id} handover @member`);
  expect(await command(f, request, { user: guest })).toBe(
    "Only the schedule's creator can edit it.",
  );
  expect(
    await f.workspace.scheduleForEdit(
      {
        ...scope(f),
        orgId: orgId.parse("another-org"),
        channelId: channel,
        threadTs: parent,
      },
      id,
    ),
  ).toBe("missing");
  await command(f, `schedule delete ${id}`, { user: admin });
  expect(await command(f, request)).toContain(`I couldn't find schedule ${id}`);
});

it("rejects a stale draft and handover offer after an interval-to-interval edit", async () => {
  const f = await fixture("revision");
  const { id } = await saved(f, { rule: { kind: "interval", minutes: 15 } });
  await expect(
    f.workspace.offerScheduleHandover({ ...scope(f), scheduleId: id, target: admin }),
  ).resolves.toContain("I sent the handover offer");
  const [offer] = await storedRows(
    f,
    "SELECT offer_id FROM schedule_offers WHERE schedule_id = ?",
    id,
  );
  const offerId = z.uuid().parse(offer?.offer_id);
  const other = { thread: "1700000000.000010" };
  await command(f, `schedule ${id} task: Stale task`);
  await command(f, `schedule ${id} time every 45 minutes`, other);
  await command(f, "confirm", other);
  await f.workspace.decideScheduleHandover({
    workspaceId: f.team,
    scheduleId: id,
    offerId,
    memberId: admin,
    decision: "accept",
  });
  expect(posts.at(-1)?.get("text")).toContain("The schedule changed. Ask for a new offer.");
  expect(await command(f, "confirm")).toContain("changed since the preview");
  expect(await command(f, "confirm")).toContain("don't have an open schedule draft");
  expect(await schedule(f, id)).toMatchObject({
    creator,
    rule: { kind: "interval", minutes: 45 },
    prompt: "Write the old digest",
  });
});

it("checks the destination for private connections and rechecks removed connections", async () => {
  const f = await fixture("connections");
  const publicSchedule = await saved(f);
  const personalSchedule = await saved(f, { channelId: dm });
  await addLinear(f);
  const update = (id: string) => `schedule ${id} task: Summarize Linear issues`;
  expect(await command(f, update(publicSchedule.id), { dm: true })).toContain("private connection");
  expect(await command(f, update(personalSchedule.id))).toContain(
    `Uses the Linear connection (\`${linear}\`)`,
  );
  await runInDurableObject(f.workspace, (_agent, state) => {
    new McpStore(state.storage).delete(linear);
  });
  expect(await command(f, "confirm")).toContain(`Can't use \`${linear}\``);
  expect(await schedule(f, personalSchedule.id)).toMatchObject({
    prompt: personalSchedule.prompt,
    connectionIds: [],
  });
  await addLinear(f);
  await command(f, update(personalSchedule.id));
  await command(f, "confirm");
  expect(await schedule(f, personalSchedule.id)).toMatchObject({
    channelId: dm,
    connectionIds: [linear],
  });
  expect(
    await storedRows(f, "SELECT connection_id FROM schedules WHERE id = ?", personalSchedule.id),
  ).toEqual([{ connection_id: linear }]);
  expect(await command(f, `schedule ${personalSchedule.id} task Summarize the backlog`)).toContain(
    `Stops using connection \`${linear}\`.`,
  );
  await command(f, "confirm");
  expect(
    await storedRows(f, "SELECT connection_id FROM schedules WHERE id = ?", personalSchedule.id),
  ).toEqual([{ connection_id: null }]);
});

it("keeps a paused schedule paused and unarmed", async () => {
  const f = await fixture("paused");
  const { id } = await saved(f);
  await command(f, `schedule pause ${id}`);
  expect(await command(f, `schedule ${id} time: every weekday at 11`)).toContain("stays paused");
  const reply = await command(f, "confirm");
  expect(reply).toContain("still paused");
  expect(reply).not.toContain("schedule run");
  expect(await schedule(f, id)).toMatchObject({
    status: "paused",
    nextFireAt: null,
    timerId: null,
    rule: { kind: "weekly", time: "11:00", days: [1, 2, 3, 4, 5] },
  });
  expect(await timers(f)).toEqual([]);
});

it("keeps a done reminder done until a time edit and wraps the changed one-off task", async () => {
  const f = await fixture("done");
  const { id } = await saved(f, {
    rule: { kind: "once", date: "2027-01-04", time: "13:00" },
    prompt: `Remind <@${creator}> to send invoices.`,
  });
  vi.mocked(Date.now).mockReturnValue(Date.parse("2027-01-04T13:00:00Z"));
  await f.workspace.fireSchedule({ scheduleId: id, occurrence: Date.now() });
  await command(f, `schedule ${id} task: to Send the NEW invoice`);
  await command(f, "confirm");
  await command(f, `schedule ${id} model ${haiku}`);
  await command(f, "confirm");
  expect(await schedule(f, id)).toMatchObject({
    status: "done",
    timerId: null,
    nextFireAt: null,
    prompt: `Remind <@${creator}> to Send the NEW invoice.`,
    model: { id: haiku },
  });
  await command(f, `schedule ${id} time: tomorrow at 9am`);
  await command(f, "confirm");
  expect(await schedule(f, id)).toMatchObject({
    status: "active",
    nextFireAt: Date.parse("2027-01-05T09:00:00Z"),
  });
});

it("reports the next failure after an edit, even when the last one was already reported", async () => {
  const f = await fixture("failure-notice");
  const { id } = await saved(f);
  const notified = () =>
    runInDurableObject(
      f.workspace,
      (_agent, { storage }) =>
        storage.sql.exec("SELECT failure_notified FROM schedules WHERE id = ?", id).one()
          .failure_notified,
    );
  await runInDurableObject(f.workspace, (_agent, { storage }) => {
    storage.sql.exec("UPDATE schedules SET failure_notified = 1 WHERE id = ?", id);
  });
  await command(f, `schedule ${id} task: Write the new digest`);
  expect(await notified()).toBe(1);
  await command(f, "confirm");
  expect(await notified()).toBe(0);
});

it("pauses for an old run's missing connection or model only while the schedule uses it", async () => {
  const f = await fixture("old-run");
  const { id } = await saved(f, { channelId: dm });
  await addLinear(f);
  await command(f, `schedule ${id} task: Summarize Linear issues`);
  await command(f, "confirm");
  const fail = async (occurrence: number, cause: object) => {
    await runInDurableObject(f.workspace, (_agent, { storage }) => {
      storage.sql.exec(
        `INSERT INTO schedule_runs (schedule_id, occurrence, state, attempts, updated_at, owner)
          VALUES (?, ?, 'running', 1, ?, ?)`,
        id,
        occurrence,
        Date.now(),
        creator,
      );
    });
    await f.workspace.finishScheduleRun({
      workspaceId: f.team,
      scheduleId: id,
      occurrence,
      attempt: 1,
      outcome: "failed",
      ...cause,
    });
    return schedule(f, id);
  };
  const connection = { pause: "connection_unavailable", unavailableConnectionId: linear } as const;
  const oldModel = { provider: "anthropic", id: "claude-retired" } as const;
  await command(f, `schedule ${id} task: Summarize the backlog`);
  await command(f, "confirm");
  const active = await schedule(f, id);
  expect(await fail(1, connection)).toMatchObject({ status: "active", timerId: active.timerId });
  expect(await fail(2, { pause: "model_unavailable", unavailableModel: oldModel })).toMatchObject({
    status: "active",
    timerId: active.timerId,
  });
  const pause = { ...scope(f), scheduleId: id, isAdmin: false, action: "pause" } as const;
  expect(await f.workspace.changeSchedule({ ...pause, unavailableModel: oldModel })).toBe("active");
  expect(await timers(f)).toHaveLength(1);

  await command(f, `schedule ${id} task: Summarize Linear issues`);
  await command(f, "confirm");
  expect(await fail(3, connection)).toMatchObject({ status: "paused", timerId: null });
});

it("runs a new owner's text as the new owner, and an unedited queued run as the old one", async () => {
  const f = await fixture("old-owner");
  const { id } = await saved(f);
  await runInDurableObject(f.workspace, (_agent, { storage }) => {
    for (const occurrence of [1, 2])
      storage.sql.exec(
        `INSERT INTO schedule_runs (schedule_id, occurrence, state, attempts, updated_at, owner)
          VALUES (?, ?, 'queued', 0, ?, ?)`,
        id,
        occurrence,
        Date.now(),
        creator,
      );
    storage.sql.exec("UPDATE schedules SET creator = ? WHERE id = ?", admin, id);
  });
  const start = (occurrence: number) =>
    f.workspace.startScheduleRun({ workspaceId: f.team, scheduleId: id, occurrence });
  expect(await start(1)).toMatchObject({ kind: "run", schedule: { creator } });
  await command(f, `schedule ${id} task: Write the admin digest`, { user: admin });
  await command(f, "confirm", { user: admin });
  expect(await start(2)).toMatchObject({
    kind: "run",
    schedule: { creator: admin, prompt: "Write the admin digest" },
  });
});

it("keeps the original record and timer when arming fails", async () => {
  const f = await fixture("arm-failure");
  const original = await saved(f);
  await command(f, `schedule ${original.id} time: every 30 minutes`);
  await runInDurableObject(f.workspace, (agent) => {
    vi.spyOn(agent, "schedule").mockRejectedValueOnce(new Error("Fixture timer failure"));
  });
  await command(f, "confirm");
  expect(await schedule(f, original.id)).toEqual({ ...original, followerCount: 0 });
  expect(await timers(f)).toMatchObject([{ id: original.timerId, callback: "fireSchedule" }]);
  await command(f, "confirm");
  expect((await schedule(f, original.id)).rule.kind).toBe("interval");
});

it("keeps recurring end dates, requires an eligible run, and clears the end for one-offs", async () => {
  const f = await fixture("end-date");
  const { id } = await saved(f);
  await command(f, `schedule ${id} until 2027-01-11`);
  const endAt = (await schedule(f, id)).endAt;
  expect(endAt).toBe(Date.parse("2027-01-12T00:00:00Z"));
  expect(await command(f, `schedule ${id} time: every Friday at 16:00`)).toContain("Next run");
  await command(f, "confirm");
  expect((await schedule(f, id)).endAt).toBe(endAt);
  vi.mocked(Date.now).mockReturnValue(Date.parse("2027-01-10T12:00:00Z"));
  expect(await command(f, `schedule ${id} time: every Tuesday at 9am`)).toContain(
    "Change or clear the end date first.",
  );
  vi.mocked(Date.now).mockReturnValue(Date.parse("2027-01-11T08:50:00Z"));
  expect(await command(f, `schedule ${id} time: today at 9am`)).toContain("clears the end date");
  vi.mocked(Date.now).mockReturnValue(Date.parse("2027-01-11T09:00:00Z"));
  expect(await command(f, "confirm")).toContain("That time has passed");
  expect((await schedule(f, id)).endAt).toBe(endAt);
  await command(f, `schedule ${id} time: tomorrow at 9am`);
  await command(f, "confirm");
  expect(await schedule(f, id)).toMatchObject({
    endAt: null,
    rule: { kind: "once", date: "2027-01-12" },
  });
});

it("enforces model policy before preview and again when confirmed", async () => {
  const f = await fixture("model-policy");
  const { id } = await saved(f);
  const opus = "claude-opus-5-5";
  expect(await command(f, `schedule ${id} model ${opus}`)).toContain("workspace default");
  const setDefault = (value: string) =>
    f.workspace.setDefaultModel({ workspaceId: f.team, setBy: admin, value: `anthropic:${value}` });
  expect(await setDefault(opus)).toBe(true);
  expect(await command(f, `schedule ${id} model ${opus}`)).toContain("Reply");
  expect(await setDefault(haiku)).toBe(true);
  expect(await command(f, "confirm")).toContain("workspace default");
  expect((await schedule(f, id)).model).toBeNull();
});

it("replaces open drafts, expires edits and still confirms legacy creation drafts", async () => {
  const f = await fixture("drafts");
  const { id } = await saved(f);
  await command(f, `schedule ${id} task: Draft to replace`);
  await command(f, "remind me tomorrow at 9am to check the build");
  await runInDurableObject(f.workspace, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE schedule_drafts SET payload = json_remove(payload, '$.model', '$.connectionIds')",
    );
  });
  expect(await command(f, "confirm")).toContain("Saved schedule");
  expect((await schedule(f, id)).prompt).toBe("Write the old digest");
  await command(f, `schedule ${id} task: Draft to expire`);
  vi.mocked(Date.now).mockReturnValue(now + 30 * 60_000);
  expect(await command(f, "confirm")).toContain("Drafts expire after 30 minutes");
  expect((await schedule(f, id)).prompt).toBe("Write the old digest");
});

it("adds the cadence revision trigger to an existing database", async () => {
  const f = await fixture("migration");
  const { id } = await saved(f, { rule: { kind: "interval", minutes: 15 } });
  await runInDurableObject(f.workspace, async (agent, state) => {
    state.storage.sql.exec("DROP TRIGGER schedule_cadence_revision");
    await agent.onStart();
  });
  const revision = () => storedRows(f, "SELECT revision FROM schedules WHERE id = ?", id);
  const before = await revision();
  await command(f, `schedule ${id} time: every 25 minutes`);
  await command(f, "confirm");
  expect(await revision()).not.toEqual(before);
});

it("lets the model tool draft an edit but waits for the member to confirm", async () => {
  const f = await fixture("tool");
  const { id, prompt } = await saved(f);
  const wiring = await wireThread(env, f.team);
  const commands = carlCommands(
    {
      workspaceId: f.team,
      channelId: channel,
      userId: creator,
      threadTs: parent,
      messageTs: parent,
      eventId: "edit-tool",
      text: "Change the scheduled task",
    },
    wiring,
  );
  const preview = await commands.manageSchedule({
    id,
    action: "set_task",
    value: "Use the new task",
  });
  expect(preview).toContain("Reply");
  expect((await schedule(f, id)).prompt).toBe(prompt);
  await command(f, "confirm");
  expect((await schedule(f, id)).prompt).toBe("Use the new task");
});

const watchUrl = "https://example.com/feed";
const eventSchedules: { rule: NewSchedule["rule"]; startsWhen: string }[] = [
  { rule: { kind: "webhook" }, startsWhen: "webhook receives a POST" },
  {
    rule: { kind: "github", repo: "acme/api", event: "issue_opened" },
    startsWhen: "matching GitHub events",
  },
  {
    rule: { kind: "slack", channelId: "CSCHEDULE", keyword: "deploy failed" },
    startsWhen: "matching Slack messages",
  },
  { rule: { kind: "watch", url: watchUrl, minutes: 60 }, startsWhen: "address it watches changes" },
];

it.each(eventSchedules)(
  "explains what starts a $rule.kind schedule when asked to edit its time",
  async ({ rule, startsWhen }) => {
    const f = await fixture(rule.kind);
    const owner = { ...scope(f), channelId: channel, threadTs: parent };
    network.use(
      http.get(
        watchUrl,
        () =>
          new HttpResponse("First version", {
            headers: { "Content-Type": "text/plain" },
          }),
      ),
    );
    expect(
      await f.workspace.saveScheduleDraft(owner, {
        rule,
        prompt: "Write a digest",
        tz: "UTC",
        threadTs: null,
      }),
    ).toBeUndefined();
    const result = await f.workspace.confirmScheduleDraft(owner);
    if (result.kind !== "saved") throw new Error(`Schedule setup failed: ${result.kind}`);
    const { id } = result.schedule;
    expect(await command(f, `schedule ${id} time: every Friday at 16:00`)).toContain(startsWhen);
    expect(await command(f, "confirm")).toContain("don't have an open schedule draft");
    if (rule.kind === "slack" || rule.kind === "github") {
      await command(f, `schedule ${id} model ${haiku}`);
      expect(await command(f, "confirm")).toBe(`Updated schedule ${id}.`);
    }
  },
);
