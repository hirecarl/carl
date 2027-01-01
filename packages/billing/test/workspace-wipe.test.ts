import { orgId, workspaceId } from "@carl/core";
import { seedActivePlan } from "@carl/testing";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { deleteWorkspaceRows, wipeBilling } from "../src/index.js";

async function organization(name: string) {
  const org = orgId.parse(`wipe-${name}`);
  await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, 0)").bind(org).run();
  return org;
}

async function install(team: string, org: string, installedAt: number) {
  await env.DB.prepare(
    `INSERT INTO slack_installations
      (team_id, org_id, bot_user_id, installed_by, bot_token_sealed, installed_at)
      VALUES (?, ?, 'U1', 'U2', 'sealed', ?)`,
  )
    .bind(team, org, installedAt)
    .run();
}

const count = async (table: string, org: string) =>
  (await env.DB.prepare(`SELECT 1 FROM ${table} WHERE org_id = ?`).bind(org).all()).results.length;

it("says what a wipe would mean for the organization's money", async () => {
  const org = await organization("money");
  const team = workspaceId.parse("TMONEY");
  await install(team, org, 1);
  await expect(wipeBilling(env.DB, team, org)).resolves.toEqual({
    lastWorkspace: true,
    planRenews: false,
    creditsMicroUsd: 0,
  });
  await seedActivePlan(env.DB, org);
  await expect(wipeBilling(env.DB, team, org)).resolves.toMatchObject({ planRenews: true });
  await env.DB.prepare("UPDATE subscriptions SET cancel_at_period_end = 1 WHERE org_id = ?")
    .bind(org)
    .run();
  const cancelled = await wipeBilling(env.DB, team, org);
  expect(cancelled.planRenews).toBe(false);
  expect(cancelled.planEndsAt).toBeGreaterThan(0);
  await install("TMONEY2", org, 1);
  await expect(wipeBilling(env.DB, team, org)).resolves.toMatchObject({ lastWorkspace: false });
});

it("deletes only this workspace's rows, and keeps a newer install", async () => {
  const org = await organization("rows");
  const other = await organization("rows-other");
  await install("TROWS", org, 5);
  await install("TKEEP", other, 5);
  for (const owner of [org, other])
    await env.DB.prepare(
      `INSERT INTO github_installations
        (installation_id, org_id, account_login, account_type, linked_by, linked_at)
        VALUES (?, ?, 'acme', 'Organization', 'U1', 0)`,
    )
      .bind(owner === org ? 1 : 2, owner)
      .run();
  const rows = { team: workspaceId.parse("TROWS"), org };

  await deleteWorkspaceRows(env.DB, { ...rows, startedAt: 4 });
  expect(await count("slack_installations", org)).toBe(1);
  expect(await count("github_installations", org)).toBe(1);

  await deleteWorkspaceRows(env.DB, { ...rows, startedAt: 6 });
  await deleteWorkspaceRows(env.DB, { ...rows, startedAt: 6 });
  expect(await count("slack_installations", org)).toBe(0);
  expect(await count("slack_knowledge_wipes", org)).toBe(0);
  expect(await count("github_installations", org)).toBe(0);
  expect(await count("slack_installations", other)).toBe(1);
  expect(await count("github_installations", other)).toBe(1);
});
