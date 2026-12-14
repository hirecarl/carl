import { microUsd } from "@carl/core";
import type { OrgId } from "@carl/core";
import { ledgerEntries } from "@carl/db";
import type { createDb } from "@carl/db";
import { and, eq, gte, lt, sql } from "drizzle-orm";

const dayMs = 86_400_000;
const days = 30;

/** Settled Carl charges for the current UTC date and its preceding 29 dates. */
export async function dailyOrgSpend(db: ReturnType<typeof createDb>, org: OrgId, now: number) {
  const end = (Math.floor(now / dayMs) + 1) * dayMs;
  const start = end - days * dayMs;
  const day = sql<number>`cast(${ledgerEntries.createdAt} / ${dayMs} as integer)`;
  const rows = await db
    .select({ day, spend: sql<number>`sum(${ledgerEntries.amount})` })
    .from(ledgerEntries)
    .where(
      and(
        eq(ledgerEntries.orgId, org),
        eq(ledgerEntries.kind, "settle"),
        gte(ledgerEntries.createdAt, start),
        lt(ledgerEntries.createdAt, end),
      ),
    )
    .groupBy(day)
    .all();
  // Own-key model holds settle at zero. The ledger only records what Carl charged.
  const amounts = new Map(rows.map(({ day, spend }) => [day, spend]));
  return Array.from({ length: days }, (_, index) => {
    const timestamp = start + index * dayMs;
    return {
      date: new Date(timestamp).toISOString().slice(0, 10),
      amount: microUsd(amounts.get(timestamp / dayMs) ?? 0),
    };
  });
}
