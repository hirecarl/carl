import { ValidationError, microUsd } from "@carl/core";
import type { OrgId } from "@carl/core";
import { ledgerEntries } from "@carl/db";
import type { createDb } from "@carl/db";
import { splitFee } from "@carl/metering";
import { and, asc, eq, gte, inArray, lt, max, sql, sum } from "drizzle-orm";
import { z } from "zod";

const amount = z.coerce.number().transform(microUsd);
const rows = z.array(
  z.object({
    at: z.int().nonnegative(),
    kind: z.enum(["topup", "settle", "refund", "grant", "expire"]),
    total: amount,
    model: amount,
    sandbox: amount,
    tools: amount,
  }),
);

/**
 * Everything that moved an organization's balance from `from` up to `to`, oldest first: one row
 * per task, top-up, grant, expiry and refund. Each charge counts when it settled, so a task that
 * runs across two periods has a row in both and the periods add up to the ledger.
 */
export async function usageExport(
  db: ReturnType<typeof createDb>,
  org: OrgId,
  { from, to, feeBps }: { readonly from: number; readonly to: number; readonly feeBps: number },
) {
  const { id, orgId, kind, amount: charged, spendKind, taskId, createdAt } = ledgerEntries;
  const at = max(createdAt);
  const item = sql`CASE WHEN ${kind} = 'settle' THEN coalesce(${taskId}, ${id}) ELSE ${id} END`;
  const spent = (name: "model" | "sandbox" | "tool") =>
    sql`sum(CASE WHEN ${kind} = 'settle' AND ${spendKind} = ${name} THEN ${charged} ELSE 0 END)`;
  const result = rows.safeParse(
    await db
      .select({
        at,
        kind,
        total: sum(charged),
        model: spent("model"),
        sandbox: spent("sandbox"),
        tools: spent("tool"),
      })
      .from(ledgerEntries)
      .where(
        and(
          eq(orgId, org),
          gte(createdAt, from),
          lt(createdAt, to),
          inArray(kind, ["topup", "settle", "refund", "grant", "expire"]),
        ),
      )
      .groupBy(kind, item)
      .orderBy(asc(at), asc(item))
      .all(),
  );
  if (!result.success) throw new ValidationError("Invalid organization ledger data");
  return result.data.map(({ at, kind, total, ...spend }) => {
    if (kind !== "settle") return { type: kind, at, total };
    const model = splitFee(spend.model, feeBps).cost;
    const sandbox = splitFee(spend.sandbox, feeBps).cost;
    const tools = splitFee(spend.tools, feeBps).cost;
    const fee = microUsd(total - model - sandbox - tools);
    return { type: "task" as const, at, total, model, sandbox, tools, fee };
  });
}
