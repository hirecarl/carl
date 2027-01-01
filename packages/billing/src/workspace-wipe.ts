import { ValidationError } from "@carl/core";
import type { OrgId, WipeBilling, WorkspaceId } from "@carl/core";
import { z } from "zod";

type Decision =
  /** Why the rows stay. */
  | { readonly keep: string }
  /** Which rows go, and the values bound to the condition's question marks. */
  | { readonly delete: string; readonly bind: readonly ("team" | "org" | "startedAt")[] };

const billing = "billing and accounting record of the organization (ADR 0059)";
const account = "sign-in account of a person or organization, not workspace data";
const noWorkspaceLeft =
  "org_id = ? AND NOT EXISTS (SELECT 1 FROM slack_installations WHERE org_id = ?)";

/**
 * What a workspace wipe does with every D1 table, run in this order. A test fails when a table is
 * added without a decision here.
 */
export const wipeTables: Record<string, Decision> = {
  // First, so the rules below can see whether the organization has a workspace left. A newer
  // install made after the wipe started stays.
  slack_installations: {
    delete: "team_id = ? AND org_id = ? AND installed_at <= ?",
    bind: ["team", "org", "startedAt"],
  },
  // Deleting the installation adds a row here, so this comes second.
  slack_knowledge_wipes: { delete: "team_id = ? AND org_id = ?", bind: ["team", "org"] },
  workspace_ai_settings: { delete: "team_id = ? AND org_id = ?", bind: ["team", "org"] },
  analytics_events: { delete: "key = 'add_to_slack:' || ?", bind: ["team"] },
  github_installations: { delete: noWorkspaceLeft, bind: ["org", "org"] },
  auto_top_ups: { delete: noWorkspaceLeft, bind: ["org", "org"] },
  analytics_clients: { delete: noWorkspaceLeft, bind: ["org", "org"] },
  orgs: { keep: billing },
  balances: { keep: billing },
  ledger_entries: { keep: `${billing}; append-only` },
  subscriptions: { keep: billing },
  checkout_attempts: { keep: billing },
  saved_cards: { keep: billing },
  auto_top_up_charges: { keep: billing },
  stripe_events: { keep: "Stripe event IDs only, so a redelivery can't pay twice" },
  user: { keep: account },
  session: { keep: account },
  account: { keep: account },
  verification: { keep: account },
  organization: { keep: account },
  member: { keep: account },
  invitation: { keep: account },
  rate_limit: { keep: "sign-in rate limit counters, not workspace data" },
};

export interface WorkspaceRows {
  readonly team: WorkspaceId;
  readonly org: OrgId;
  readonly startedAt: number;
}

/** Deletes the workspace's D1 rows in one transaction. Safe to run again. */
export async function deleteWorkspaceRows(d1: D1Database, rows: WorkspaceRows) {
  await d1.batch(
    Object.entries(wipeTables).flatMap(([table, decision]) =>
      "delete" in decision
        ? [
            d1
              .prepare(`DELETE FROM ${table} WHERE ${decision.delete}`)
              .bind(...decision.bind.map((name) => rows[name])),
          ]
        : [],
    ),
  );
}

const billingRow = z.object({
  others: z.int(),
  renews: z.int(),
  endsAt: z.int().nullable(),
  credits: z.int().nonnegative(),
});

/** What deleting this workspace would mean for the money of its organization. */
export async function wipeBilling(
  d1: D1Database,
  team: WorkspaceId,
  org: OrgId,
): Promise<WipeBilling> {
  const row = await d1
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM slack_installations WHERE org_id = ?1 AND team_id <> ?2) AS others,
        EXISTS (SELECT 1 FROM subscriptions WHERE org_id = ?1
          AND status NOT IN ('canceled', 'incomplete_expired') AND cancel_at_period_end = 0
          AND reversed_at IS NULL AND refused_at IS NULL) AS renews,
        (SELECT MAX(current_period_end) FROM subscriptions WHERE org_id = ?1
          AND status NOT IN ('canceled', 'incomplete_expired') AND cancel_at_period_end = 1) AS endsAt,
        COALESCE((SELECT included_micro_usd + purchased_micro_usd FROM balances WHERE org_id = ?1), 0)
          AS credits`,
    )
    .bind(org, team)
    .first();
  const parsed = billingRow.safeParse(row);
  if (!parsed.success) throw new ValidationError("Invalid organization billing data");
  const { others, renews, endsAt, credits } = parsed.data;
  return {
    lastWorkspace: others === 0,
    planRenews: renews === 1,
    ...(endsAt !== null && { planEndsAt: endsAt }),
    creditsMicroUsd: credits,
  };
}
