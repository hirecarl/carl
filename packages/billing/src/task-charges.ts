import { microUsd, taskId } from "@carl/core";
import type { OrgId, TaskId } from "@carl/core";
import { ledgerEntries } from "@carl/db";
import type { createDb } from "@carl/db";
import { and, eq, gt, inArray, sql } from "drizzle-orm";

/** Settlements already include Carl's fee. Zero-cost own-key settlements have no charge. */
export async function taskCharges(
  db: ReturnType<typeof createDb>,
  org: OrgId,
  tasks: readonly TaskId[],
) {
  if (!tasks.length) return new Map<TaskId, ReturnType<typeof microUsd>>();
  const { amount, kind, orgId, taskId: task } = ledgerEntries;
  const rows = await db
    .select({ task, total: sql<number>`sum(${amount})` })
    .from(ledgerEntries)
    .where(and(eq(orgId, org), eq(kind, "settle"), gt(amount, 0), inArray(task, tasks)))
    .groupBy(task)
    .all();
  return new Map(rows.map(({ task, total }) => [taskId.parse(task), microUsd(total)]));
}
