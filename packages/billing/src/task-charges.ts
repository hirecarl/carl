import { microUsd, taskId } from "@carl/core";
import type { OrgId, ReservationId, TaskId } from "@carl/core";
import { createDb, ledgerEntries } from "@carl/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { workspaceReservations } from "./workspace-reservations.js";

/** Settlements already include Carl's fee. Zero-cost own-key settlements have no charge. */
export async function taskCharges(
  d1: D1Database,
  org: OrgId,
  tasks: readonly TaskId[],
  reservations: readonly ReservationId[],
) {
  if (!tasks.length || !reservations.length) return new Map<TaskId, ReturnType<typeof microUsd>>();
  const { amount, kind, orgId, taskId: task } = ledgerEntries;
  const rows = await createDb(d1)
    .select({ task, total: sql<number>`sum(${amount})` })
    .from(ledgerEntries)
    .where(
      and(
        eq(orgId, org),
        eq(kind, "settle"),
        gt(amount, 0),
        sql`${task} IN (SELECT value FROM json_each(${JSON.stringify(tasks)}))`,
        workspaceReservations(reservations),
      ),
    )
    .groupBy(task)
    .all();
  return new Map(rows.map(({ task, total }) => [taskId.parse(task), microUsd(total)]));
}
