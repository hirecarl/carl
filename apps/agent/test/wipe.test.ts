import { wipeTables } from "@carl/billing";
import { memberId, orgId, workspaceId } from "@carl/core";
import type { OrgId, WorkspaceId } from "@carl/core";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { seedActivePlan } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { applyD1Migrations, createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConnectionsApi } from "../src/connections-api.js";
import type { WorkspaceWipe } from "../src/workspace-wipe.js";

const network = setupNetwork();
const admin = memberId.parse("U_INSTALLER");
const member = memberId.parse("U_MEMBER");
const posted: { method: string; token: string; text: string }[] = [];

beforeAll(async () => {
  if (env.DB && env.TEST_MIGRATIONS) await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  network.enable();
});
afterAll(() => {
  network.disable();
});
beforeEach(() => {
  posted.length = 0;
  network.resetHandlers();
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const body = await request.formData();
      const field = (key: string) => z.string().safeParse(body.get(key)).data ?? "";
      posted.push({
        method: params.method,
        token: request.headers.get("authorization") ?? field("token"),
        text: field("text") || field("markdown_text"),
      });
      switch (params.method) {
        case "auth.test":
          return HttpResponse.json({
            ok: true,
            team_id: "T_ACME",
            user_id: "U_CARL",
            url: "https://acme.slack.com/",
            team: "Acme",
          });
        case "users.info":
          return HttpResponse.json({
            ok: true,
            user: { id: field("user"), is_admin: field("user") === admin, is_restricted: false },
          });
        case "users.list":
          return HttpResponse.json({
            ok: true,
            members: [{ id: admin, name: "ada", real_name: "Ada", is_admin: true }],
          });
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: "D_ADMIN" } });
        default:
          return HttpResponse.json({ ok: true, ts: "1.0" });
      }
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

const hosted = it.runIf(Boolean(env.DB));
const database = () => {
  if (!env.DB) throw new Error("Expected D1");
  return env.DB;
};
const api = () => new ConnectionsApi(createExecutionContext(), env);

/** A workspace with settings, an audit entry and a thread that holds something. */
async function workspace(name: string) {
  const team = workspaceId.parse(`T_WIPE_${name}`);
  const org = orgId.parse(`wipe-${name}`);
  if (env.DB) await install(team, org);
  const agent = await getAgentByName(env.WORKSPACE_AGENT, team);
  await agent.setWorkspaceInstructions({ workspaceId: team, setBy: admin, text: `Notes ${name}` });
  const actor = { workspaceId: team, memberId: member, orgId: env.DB ? org : undefined };
  const draft = { title: "Plan", html: "<h1>Plan</h1>", files: [], private: false };
  await agent.publishPage({ ...actor, channelId: "C1" }, draft);
  const threadName = `${team}:C1:1.000001`;
  const thread = await getAgentByName(env.THREAD_AGENT, threadName);
  await agent.enterThread(threadName);
  await runInDurableObject(thread, (_agent, { storage }) => {
    storage.kv.put("engaged", true);
  });
  return { team, org, agent, thread, threadName };
}

async function install(team: WorkspaceId, org: OrgId) {
  await database()
    .prepare("INSERT INTO orgs (id, created_at) VALUES (?, 0) ON CONFLICT DO NOTHING")
    .bind(org)
    .run();
  const installations = new D1SlackInstallations(
    database(),
    await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY),
  );
  await installations.link(
    {
      teamId: team,
      orgId: org,
      botUserId: memberId.parse("U_CARL"),
      botToken: `xoxb-${team}`,
      installerUserId: admin,
    },
    0,
  );
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

/** Ends the waiting period and runs the timer once. */
async function runDueWipe({ agent }: Workspace) {
  await runInDurableObject(agent, async (instance, { storage }) => {
    const pending = z.looseObject({ dueAt: z.number() }).parse(storage.kv.get("wipe:request"));
    storage.kv.put("wipe:request", { ...pending, dueAt: Date.now() - 1 });
    await instance.tickWipe();
  });
}

/** Rows in every table the object made itself, and its keys. */
function contents({ agent, thread }: Workspace) {
  const read = (_agent: unknown, { storage }: DurableObjectState) => {
    const names = storage.sql
      .exec<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table'
          AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
          AND name NOT LIKE 'cf\\_%' ESCAPE '\\' AND name NOT LIKE 'knowledge\\_fts\\_%' ESCAPE '\\'
          AND name NOT LIKE 'mcp\\_tool\\_search\\_%' ESCAPE '\\'`,
      )
      .toArray();
    const rows = names
      .map(({ name }) => ({
        name,
        total: storage.sql.exec<{ total: number }>(`SELECT COUNT(*) AS total FROM "${name}"`).one()
          .total,
      }))
      .filter(({ total }) => total > 0)
      .map(({ name }) => name);
    const keys = [...storage.kv.list()].map(([key]) => key).filter((key) => !key.startsWith("cf_"));
    return { rows, keys };
  };
  return Promise.all([runInDurableObject(agent, read), runInDurableObject(thread, read)] as const);
}

const installations = async (team: WorkspaceId) =>
  (
    await database()
      .prepare("SELECT team_id FROM slack_installations WHERE team_id = ?")
      .bind(team)
      .all()
  ).results.length;

hosted("decides what the wipe does with every D1 table", async () => {
  const { results } = await database()
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
        AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'd1_migrations'`,
    )
    .all<{ name: string }>();
  // A new table needs a line in packages/billing/src/workspace-wipe.ts and in ADR 0060.
  expect(results.map(({ name }) => name).sort()).toEqual(Object.keys(wipeTables).sort());
});

it("takes requests from admins who type the workspace name, and lets them cancel", async () => {
  const { team, agent } = await workspace("ASK");
  await expect(agent.wipePreview(team, member)).resolves.toBeUndefined();
  await expect(agent.requestWipe(team, member, "Acme")).resolves.toBe("forbidden");
  await expect(agent.requestWipe(team, admin, "acme")).resolves.toBe("wrong_name");
  await expect(agent.requestWipe(team, admin, "Acme")).resolves.toBe("requested");
  await expect(agent.requestWipe(team, admin, "Acme")).resolves.toBe("already_requested");
  await expect(agent.cancelWipe(team, member)).resolves.toBe("forbidden");

  // Nothing is deleted while the request waits.
  await runInDurableObject(agent, (instance) => instance.tickWipe());
  await expect(agent.workspaceInstructions(team)).resolves.toBe("Notes ASK");

  await expect(agent.cancelWipe(team, admin)).resolves.toBe("cancelled");
  await expect(agent.cancelWipe(team, admin)).resolves.toBe("nothing_to_cancel");
  await expect(agent.workspaceInstructions(team)).resolves.toBe("Notes ASK");
});

it("deletes one workspace, refuses late work and can be set up again", async () => {
  const gone = await workspace("GONE");
  const kept = await workspace("KEPT");
  for (const { agent, team } of [gone, kept])
    await agent.setBrandKit({
      workspaceId: team,
      setBy: admin,
      text: { colors: "#112233", font: "Inter", tone: "Warm." },
    });
  const before = await contents(kept);
  const sentBefore = Date.now() - 1_000;
  await gone.agent.requestWipe(gone.team, admin, "Acme");
  await runDueWipe(gone);

  const [store, thread] = await contents(gone);
  expect(store).toEqual({ rows: [], keys: ["wipe:done-at"] });
  expect(thread).toEqual({ rows: [], keys: [] });
  await expect(contents(kept)).resolves.toEqual(before);
  await expect(gone.agent.brandKit(gone.team)).resolves.toBeUndefined();
  await expect(kept.agent.brandKit(kept.team)).resolves.toMatchObject({ font: "Inter" });
  await expect(kept.agent.workspaceInstructions(kept.team)).resolves.toBe("Notes KEPT");
  if (env.DB) {
    await expect(installations(gone.team)).resolves.toBe(0);
    await expect(installations(kept.team)).resolves.toBe(1);
    expect(posted.filter(({ method }) => method === "auth.revoke")).toEqual([
      expect.objectContaining({ token: expect.stringContaining(gone.team) as unknown }),
    ]);
  }

  // A queued Slack event, a channel message and a thread job from before the wipe.
  await expect(gone.agent.claimEvent("Ev-late", gone.team, { sentAt: sentBefore })).resolves.toBe(
    false,
  );
  await expect(gone.agent.enterThread(gone.threadName, sentBefore)).resolves.toMatchObject({
    admitted: false,
  });
  await gone.agent.observeKnowledge({
    workspaceId: gone.team,
    eventId: "Ev-old-message",
    event: {
      kind: "observed",
      channelId: "C1",
      message: { user: member, ts: (sentBefore / 1_000).toFixed(6), text: "old news" },
    },
  });
  await runInDurableObject(gone.agent, (instance) => instance.tickWipe());
  await expect(contents(gone)).resolves.toEqual([store, thread]);

  if (env.DB) await install(gone.team, gone.org);
  await gone.agent.setWorkspaceInstructions({
    workspaceId: gone.team,
    setBy: admin,
    text: "Fresh",
  });
  await expect(gone.agent.workspaceInstructions(gone.team)).resolves.toBe("Fresh");
  await expect(
    gone.agent.claimEvent("Ev-new", gone.team, { sentAt: Date.now() + 1_000 }),
  ).resolves.toBe(true);
  await expect(gone.agent.enterThread(gone.threadName)).resolves.toMatchObject({ admitted: true });
});

it("erases what a thread from before the wipe still holds when it is next used", async () => {
  const target = await workspace("LEGACY");
  // A thread the workspace never listed, as one from before this release would be.
  const legacy = await getAgentByName(env.THREAD_AGENT, `${target.team}:C1:9.000001`);
  await runInDurableObject(legacy, (_agent, { storage }) => {
    storage.kv.put("engaged", true);
  });
  await target.agent.requestWipe(target.team, admin, "Acme");
  await runDueWipe(target);
  await runInDurableObject(legacy, async (instance, { storage }) => {
    const thread = instance as unknown as { enter(team: WorkspaceId): Promise<boolean> };
    await expect(thread.enter(target.team)).resolves.toBe(true);
    expect([...storage.kv.list()].map(([key]) => key)).not.toContain("engaged");
  });
});

it("finishes by itself after failing at a step", async () => {
  const target = await workspace("CRASH");
  await target.agent.requestWipe(target.team, admin, "Acme");
  await runInDurableObject(target.agent, (instance) => {
    const steps = instance as unknown as { closeReservations(): Promise<void> };
    vi.spyOn(steps, "closeReservations").mockRejectedValueOnce(new Error("crash"));
  });
  await runDueWipe(target);
  // The threads are gone and the rest is still there. The wipe can no longer be cancelled.
  await expect(target.agent.cancelWipe(target.team, admin)).resolves.toBe("already_started");
  await expect(target.agent.claimEvent("Ev-during", target.team)).resolves.toBe(false);
  const [, thread] = await contents(target);
  expect(thread.keys).toEqual([]);

  await runInDurableObject(target.agent, async (instance) => {
    // Hosted fails once more, after the Slack token is revoked and the D1 rows are gone.
    const { wipeDeps } = instance as unknown as { wipeDeps: Parameters<WorkspaceWipe["tick"]>[0] };
    const { hosted: outside } = wipeDeps;
    if (outside) {
      const remove = outside.remove.bind(outside);
      vi.spyOn(outside, "remove").mockImplementationOnce(async (org, startedAt) => {
        await remove(org, startedAt);
        throw new Error("crash");
      });
      await instance.tickWipe();
    }
    await instance.tickWipe();
    vi.restoreAllMocks();
  });
  const [store] = await contents(target);
  expect(store).toEqual({ rows: [], keys: ["wipe:done-at"] });
});

/** What Slack's uninstall event does: the installation goes, and the workspace hears about it. */
async function uninstall({ team, org, agent }: Workspace) {
  await database().prepare("DELETE FROM slack_installations WHERE team_id = ?").bind(team).run();
  await agent.clearKnowledge(team, Date.now(), org);
}
const tick = ({ agent }: Workspace) => runInDurableObject(agent, (instance) => instance.tickWipe());
const pendingWipe = ({ agent }: Workspace) =>
  runInDurableObject(agent, (_agent, { storage }) =>
    z.looseObject({ dueAt: z.number() }).optional().parse(storage.kv.get("wipe:request")),
  );

hosted(
  "deletes everything within a day of an uninstall, even with a plan that renews",
  async () => {
    const target = await workspace("LEFT");
    await seedActivePlan(database(), target.org);
    await uninstall(target);
    await tick(target);
    await expect(target.agent.workspaceInstructions(target.team)).resolves.toBe("Notes LEFT");
    const due = (await pendingWipe(target))?.dueAt ?? Infinity;
    expect(due - Date.now()).toBeLessThan(23 * 60 * 60 * 1_000);

    await runDueWipe(target);
    const [store, thread] = await contents(target);
    expect(store).toEqual({ rows: [], keys: ["wipe:done-at"] });
    expect(thread).toEqual({ rows: [], keys: [] });
  },
);

hosted("keeps the data when the same organization installs Carl again in time", async () => {
  const target = await workspace("BACK");
  await uninstall(target);
  await install(target.team, target.org);
  await runDueWipe(target);
  await expect(pendingWipe(target)).resolves.toBeUndefined();
  await expect(target.agent.workspaceInstructions(target.team)).resolves.toBe("Notes BACK");

  // An admin's own request outlives an uninstall and a reinstall.
  await target.agent.requestWipe(target.team, admin, "Acme");
  const asked = await pendingWipe(target);
  await uninstall(target);
  await install(target.team, target.org);
  await tick(target);
  await expect(pendingWipe(target)).resolves.toEqual(asked);
});

hosted(
  "deletes at once when another organization installs Carl, and keeps its install",
  async () => {
    const target = await workspace("MOVED");
    await uninstall(target);
    await install(target.team, orgId.parse("wipe-new-owner"));
    await tick(target);
    await expect(target.agent.workspaceInstructions(target.team)).resolves.toBeUndefined();
    await expect(installations(target.team)).resolves.toBe(1);
    expect(posted.filter(({ method }) => method === "auth.revoke")).toEqual([]);
  },
);

hosted("refuses while the plan renews, and never touches the billing records", async () => {
  const target = await workspace("PLAN");
  await seedActivePlan(database(), target.org);
  await expect(target.agent.requestWipe(target.team, admin, "Acme")).resolves.toBe("plan_renews");
  await database()
    .prepare("UPDATE subscriptions SET cancel_at_period_end = 1 WHERE org_id = ?")
    .bind(target.org)
    .run();
  await expect(target.agent.requestWipe(target.team, admin, "Acme")).resolves.toBe("requested");
  await runDueWipe(target);
  await expect(installations(target.team)).resolves.toBe(0);
  const { results } = await database()
    .prepare("SELECT org_id FROM subscriptions WHERE org_id = ?")
    .bind(target.org)
    .all();
  expect(results).toHaveLength(1);
});

hosted("gives the dashboard's wipe and export to this workspace's admins only", async () => {
  const target = await workspace("WEB");
  const other = await workspace("WEB_OTHER");
  const caller = { workspaceId: target.team, memberId: admin, orgId: target.org };
  const notAdmin = { ...caller, memberId: member };
  const foreign = { ...caller, orgId: other.org };
  const query = { filter: "all" as const, from: 0, to: Date.now() + 60_000 };
  await expect(api().wipePreview(notAdmin)).resolves.toEqual({ role: "member" });
  await expect(api().wipePreview(foreign)).resolves.toEqual({ role: "ineligible" });
  await expect(api().auditExport({ ...notAdmin, query })).resolves.toEqual({ role: "member" });
  await expect(api().auditExport({ ...foreign, query })).resolves.toEqual({ role: "ineligible" });
  const name = { kind: "delete" as const, name: "Wrong" };
  await expect(api().changeWipe({ ...caller, action: name })).resolves.toEqual({
    notice: "That is not the workspace name, so nothing changed.",
  });

  await runInDurableObject(target.agent, (_agent, { storage }) => {
    storage.sql.exec(
      `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 600)
      INSERT INTO audit_events (id, at, actor, org_id, kind, detail, link)
        SELECT printf('event-%04d', i), ? - (i / 3), ?, ?, 'always_allow_button',
          '{"kind":"always_allow_button","shown":true}', NULL FROM n`,
      Date.now() - 1_000,
      admin,
      target.org,
    );
  });
  const first = await api().auditExport({ ...caller, query });
  if (first.role !== "admin" || !first.next) throw new Error("Expected two pages");
  const second = await api().auditExport({ ...caller, query: { ...query, before: first.next } });
  if (second.role !== "admin") throw new Error("Expected a page");
  const ids = [...first.rows, ...second.rows].map(({ id }) => id);
  // 600 inserted and the instructions edit and the page, each once, then nothing more.
  expect(new Set(ids).size).toBe(602);
  expect(ids).toHaveLength(602);
  expect(second.next).toBeUndefined();

  const after = await api().auditExport({ ...caller, query });
  if (after.role !== "admin") throw new Error("Expected a page");
  expect(after.rows[0]?.detail).toMatchObject({ kind: "audit_export", filter: "all" });
});
