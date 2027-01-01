import { D1LedgerRepository } from "@carl/billing";
import { memberId, microUsd, orgId, taskId, workspaceId } from "@carl/core";
import type { InboundMessage, MemberId, OrgId, WorkspaceId } from "@carl/core";
import { D1SlackInstallations, importTokenKey } from "@carl/slack";
import { seedActivePlan } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { usageCommand } from "../src/usage-commands.js";
import { wireThread } from "../src/wiring/thread.js";
import { WorkspaceLedger } from "../src/workspace-ledger.js";
import { WorkspaceLimits } from "../src/workspace-limits.js";

const hosted = Boolean(env.DB);
const hostedIt = it.runIf(hosted);
const selfHostIt = it.runIf(!hosted);
const network = setupNetwork();
const requests: { method: string; body: FormData }[] = [];
const admin = memberId.parse("U_ADMIN");
const installer = memberId.parse("U_INSTALLER");
const alice = memberId.parse("U_ALICE");
const bob = memberId.parse("U_BOB");
let ledger: D1LedgerRepository | undefined;
let installations: D1SlackInstallations | undefined;
let tasks = 0;

beforeAll(async () => {
  if (env.DB) {
    if (!env.TEST_MIGRATIONS) throw new Error("Expected the hosted test migrations");
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    ledger = new D1LedgerRepository(env.DB);
    installations = new D1SlackInstallations(
      env.DB,
      await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY),
    );
  }
  network.enable();
});
afterAll(() => {
  network.disable();
});

beforeEach(() => {
  requests.length = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const { method } = params;
      // Carl's own identity lookup is not part of what these tests count.
      if (method === "auth.test")
        return HttpResponse.json({ ok: true, user_id: "U_carl", bot_id: "B_carl" });
      const body = await request.formData();
      requests.push({ method, body });
      if (method === "users.list") {
        return HttpResponse.json({ ok: true, members: [{ id: admin, is_admin: true }] });
      }
      if (method === "users.info") {
        const id = field(body, "user");
        return HttpResponse.json({ ok: true, user: { id, is_admin: id === admin } });
      }
      if (method === "conversations.open") {
        return HttpResponse.json({ ok: true, channel: { id: `D_${field(body, "users")}` } });
      }
      return HttpResponse.json({ ok: true, ts: "1700000000.000100" });
    }),
  );
});

function field(body: FormData, key: string) {
  const value = body.get(key);
  return typeof value === "string" ? value : "";
}

/** Hosted holds include Carl's 10% fee, rounded up. */
function charged(cost: number) {
  return hosted ? cost + Math.ceil(cost / 10) : cost;
}

function adminDms() {
  return requests.flatMap(({ method, body }) =>
    method === "chat.postMessage" && body.get("channel") === `D_${admin}`
      ? [field(body, "text")]
      : [],
  );
}

async function workspace(name: string, balance = 100_000) {
  const team = workspaceId.parse(name);
  let org: OrgId | undefined;
  if (env.DB && ledger && installations) {
    org = orgId.parse(`org-${name}`);
    await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, ?)").bind(org, 0).run();
    await seedActivePlan(env.DB, org);
    const botToken = `xoxb-fixture-${name}`;
    const botUserId = memberId.parse("U_CARL");
    await installations.link(
      { teamId: team, orgId: org, botUserId, botToken, installerUserId: installer },
      0,
    );
    await topUp(org, "fixture-topup", balance, 0);
  }
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  const reserve = (member: MemberId, cost: number) =>
    stub.reserve(
      {
        workspaceId: team,
        memberId: member,
        taskId: taskId.parse(`task-${String(++tasks)}`),
        kind: "model",
        maxCost: microUsd(cost),
      },
      org,
    );
  const spend = async (member: MemberId, cost: number) => {
    const result = await reserve(member, cost);
    if (result.kind !== "reserved") throw new Error(`Expected a reservation, got ${result.kind}`);
    await stub.settle(result.reservation.id, microUsd(cost));
    return result.reservation.id;
  };
  const limitOf = async (member: MemberId) =>
    (await stub.usageSummary({ workspaceId: team, memberId: member, includeWorkspace: false }))
      .member.limit;
  const mirror = () =>
    runInDurableObject(stub, (agent) =>
      new WorkspaceLedger(team, agent.sql.bind(agent)).entries(team, {}),
    );
  return { team, org, stub, reserve, spend, limitOf, mirror };
}

async function topUp(org: OrgId, key: string, amount: number, createdAt = Date.now()) {
  await ledger?.append(org, {
    kind: "topup",
    amount: microUsd(amount),
    idempotencyKey: key,
    createdAt,
  });
}

function message(team: WorkspaceId, userId: MemberId, text: string): InboundMessage {
  return {
    workspaceId: team,
    channelId: "C_USAGE",
    threadTs: "1.1",
    messageTs: "1.1",
    userId,
    eventId: `Ev_${String(++tasks)}`,
    text: `<@U_CARL> ${text}`,
    trigger: "mention",
  };
}

it("looks up member override, then workspace default, then configuration", async () => {
  const { team, stub, limitOf } = await workspace("T_PRECEDENCE");
  const configDefault = hosted ? undefined : 100_000;
  expect(await limitOf(alice)).toBe(configDefault);
  const setDefault = (setting: Parameters<typeof stub.setDefaultMemberLimit>[0]["setting"]) =>
    stub.setDefaultMemberLimit({ workspaceId: team, setBy: admin, setting });
  await setDefault({ kind: "limit", amount: microUsd(30_000) });
  await stub.setMemberLimit({ workspaceId: team, memberId: alice, setBy: admin, limit: 70_000 });
  expect([await limitOf(alice), await limitOf(bob)]).toEqual([70_000, 30_000]);
  await setDefault({ kind: "none" });
  expect([await limitOf(alice), await limitOf(bob)]).toEqual([70_000, undefined]);
  await stub.setMemberLimit({ workspaceId: team, memberId: alice, setBy: admin, limit: null });
  expect(await limitOf(alice)).toBeUndefined();
  await setDefault({ kind: "inherit" });
  expect(await limitOf(alice)).toBe(configDefault);
  const other = workspaceId.parse("T_OTHER");
  await runInDurableObject(stub, (agent) => {
    expect(() => {
      void agent.setMemberLimit({ workspaceId: other, memberId: alice, setBy: admin, limit: 1 });
    }).toThrow("Workspace spend does not match this agent");
  });

  const overrides = await runInDurableObject(stub, (agent) => {
    const limits = new WorkspaceLimits(agent.sql.bind(agent), microUsd(5));
    limits.setMember(bob, microUsd(9), admin, 1);
    return {
      bob: limits.memberLimit(bob),
      alice: limits.memberLimit(alice),
      all: limits.overrides(),
    };
  });
  expect(overrides).toEqual({
    bob: 9,
    alice: 5,
    all: [{ memberId: bob, limit: 9, setBy: admin, updatedAt: 1 }],
  });
});

it("enforces a stored member limit in the reserve step at the exact boundary", async () => {
  const { team, org, stub, reserve, mirror } = await workspace("T_MEMBER_LIMIT");
  const limit = charged(20_000);
  await stub.setMemberLimit({ workspaceId: team, memberId: bob, setBy: admin, limit });
  const held = await reserve(bob, 20_000);
  if (held.kind !== "reserved") throw new Error("Expected to reserve exactly the limit");
  const before = org && (await ledger?.entries(org, {}));
  await expect(reserve(bob, 1)).resolves.toEqual({ kind: "spend_limit", scope: "member" });
  // Hosted refuses before writing a hold to the org ledger.
  if (org) expect(await ledger?.entries(org, {})).toEqual(before);
  await expect(reserve(alice, 1)).resolves.toMatchObject({ kind: "reserved" });

  await stub.settle(held.reservation.id, microUsd(5_000));
  await expect(reserve(bob, 15_000)).resolves.toMatchObject({ kind: "reserved" });
  await expect(reserve(bob, 1)).resolves.toMatchObject({ kind: "spend_limit" });
  if (org) {
    const byKey = (a: { idempotencyKey: string }, b: { idempotencyKey: string }) =>
      a.idempotencyKey.localeCompare(b.idempotencyKey);
    const rows = (await ledger?.entries(org, {}))?.filter(({ kind }) => kind !== "topup");
    expect([...(await mirror())].sort(byKey)).toEqual(rows?.sort(byKey));
  }
});

selfHostIt("alerts admins once per threshold of the monthly cap", async () => {
  const { team, stub, reserve, spend } = await workspace("T_ALERTS");
  await stub.setDefaultMemberLimit({ workspaceId: team, setBy: admin, setting: { kind: "none" } });
  const first = await spend(alice, 100_000);
  await vi.waitFor(() => {
    expect(adminDms()).toHaveLength(1);
  });
  expect(adminDms()[0]).toContain("used 50% of its monthly cap ($0.10 of $0.20)");
  await stub.settle(first, microUsd(100_000));
  await spend(bob, 60_000);
  await vi.waitFor(() => {
    expect(adminDms()).toHaveLength(2);
  });
  expect(adminDms()[1]).toContain("used 80%");
  await expect(reserve(bob, 40_001)).resolves.toEqual({ kind: "spend_limit", scope: "workspace" });
  await vi.waitFor(() => {
    expect(adminDms()).toHaveLength(3);
  });
  expect(adminDms()[2]).toContain("used 100%");
  await reserve(bob, 40_001);
  await stub.weeklyUsageReport();
  // The weekly report runs after the queued alert check, so a duplicate would come first.
  expect(adminDms()).toHaveLength(4);
  expect(adminDms()[3]).toContain("Carl weekly usage report");
});

selfHostIt("names only the highest threshold crossed by one settle", async () => {
  const { team, stub, spend } = await workspace("T_ALERT_JUMP");
  await stub.setDefaultMemberLimit({ workspaceId: team, setBy: admin, setting: { kind: "none" } });
  await spend(alice, 170_000);
  await stub.weeklyUsageReport();
  expect(adminDms()).toHaveLength(2);
  expect(adminDms()[0]).toContain("used 80%");
  expect(adminDms().join("\n")).not.toContain("used 50%");
});

hostedIt("alerts per top-up and on insufficient credits, including the installer", async () => {
  const { org, reserve, spend } = await workspace("T_TOPUP_ALERTS");
  if (!org) throw new Error("Expected a hosted org");
  const dms = () =>
    requests
      .filter(({ method }) => method === "chat.postMessage")
      .map(({ body }) => [body.get("channel"), field(body, "text")]);
  await spend(alice, 50_000);
  await vi.waitFor(() => {
    expect(dms()).toHaveLength(2);
  });
  expect(dms().map(([channel]) => channel)).toEqual([`D_${installer}`, `D_${admin}`]);
  expect(dms()[0]?.[1]).toContain("used 50% of the credits from its latest top-up");

  await topUp(org, "second-topup", 1_000_000);
  await spend(alice, 500_000);
  await vi.waitFor(() => {
    expect(dms()).toHaveLength(4);
  });
  expect(dms()[3]?.[1]).toContain("used 50%");
  await expect(reserve(alice, 10_000_000)).resolves.toEqual({ kind: "insufficient_funds" });
  await vi.waitFor(() => {
    expect(dms()).toHaveLength(6);
  });
  expect(dms()[5]?.[1]).toContain("used 100%");
});

it("registers the weekly report once and sends it at most once per week", async () => {
  const { stub, spend } = await workspace("T_WEEKLY");
  const reports = await runInDurableObject(stub, async (agent) => {
    await agent.onStart();
    await agent.onStart();
    return (await agent.listSchedules()).filter(({ callback }) => callback === "weeklyUsageReport");
  });
  expect(reports).toMatchObject([{ type: "cron", cron: "0 15 * * 1" }]);

  await stub.weeklyUsageReport();
  expect(adminDms()).toEqual([]);
  await spend(alice, 10_000);
  await stub.weeklyUsageReport();
  await stub.weeklyUsageReport();
  expect(adminDms()).toHaveLength(1);
  expect(adminDms()[0]).toContain("*Last 7 days:* $0.01");
  expect(adminDms()[0]).toContain(`Top members: <@${alice}>`);
});

it("answers `usage` for members and lets only admins change limits", async () => {
  const { team, stub, spend } = await workspace("T_USAGE");
  const isAdmin = (member: MemberId) => Promise.resolve(member === admin);
  const run = (member: MemberId, text: string) =>
    usageCommand(message(team, member, text), { store: () => Promise.resolve(stub), isAdmin });
  await spend(alice, 12_345);

  const own = await run(alice, "usage");
  expect(own).toContain("*Your Carl usage this month:* $0.01");
  expect(own).not.toContain("Workspace this month");
  const full = await run(admin, "usage");
  expect(full).toContain("Workspace this month");
  expect(full).toContain(hosted ? "Credits:" : "Monthly cap:");

  expect(await run(alice, `usage limit <@${bob}> 20`)).toBe(
    "Only workspace admins and owners can change spend limits.",
  );
  expect(await run(alice, "usage default-limit none")).toContain("Only workspace admins");
  expect(await run(admin, `usage limit <@${bob}> $20.50`)).toBe(
    `Set <@${bob}>'s monthly limit to $20.50.`,
  );
  expect(await run(bob, "usage")).toContain("Your monthly limit: $20.50. Remaining: $20.50.");
  expect(await run(admin, `usage limit <@${bob}|bob> none`)).toContain("default applies");
  expect(await run(admin, "usage default-limit 15")).toBe(
    "Set the default monthly member limit to $15.00.",
  );
  expect(await run(bob, "usage")).toContain("Your monthly limit: $15.00.");
  expect(await run(admin, "usage default-limit none")).toContain("Removed the default");
  expect(await run(bob, "usage")).toContain("You don't have a monthly limit.");

  for (const amount of ["0", "-1", "100000.01", "1.234", "abc", "$"]) {
    expect(await run(admin, `usage limit <@${bob}> ${amount}`)).toContain("Use a dollar amount");
  }
  expect(await run(admin, "usage limit bob 20")).toContain("Mention the member");
  expect(await run(admin, "usage limit")).toContain("Use `usage`");
  expect(await run(admin, "usages")).toBeUndefined();
  expect(
    await usageCommand(
      { ...message(team, admin, "usage"), trigger: "follow-up" },
      {
        store: () => Promise.reject(new Error("unused")),
        isAdmin,
      },
    ),
  ).toBeUndefined();
  expect(await run(admin, "usage limit <@U_BOB> 100000")).toContain("$100000.00");
  expect(
    await stub.usageSummary({ workspaceId: team, memberId: bob, includeWorkspace: true }),
  ).toMatchObject({
    member: { limit: 100_000_000_000 },
    workspace: { defaultLimit: { setting: { kind: "none" } } },
  });
});

it("decides admins from Slack roles, plus the installer in hosted mode", async () => {
  const { team } = await workspace("T_ADMINS");
  const { admins } = await wireThread(env, team);
  expect(await admins.isAdmin(admin)).toBe(true);
  expect(await admins.isAdmin(alice)).toBe(false);
  expect(await admins.isAdmin(installer)).toBe(hosted);
  expect(await admins.list()).toEqual(hosted ? [installer, admin] : [admin]);

  network.use(
    http.post("https://slack.com/api/:method", () =>
      HttpResponse.json({ ok: false, error: "ratelimited" }),
    ),
  );
  expect(await admins.isAdmin(admin)).toBe(false);
  expect(await admins.list()).toEqual(hosted ? [installer] : []);
});
