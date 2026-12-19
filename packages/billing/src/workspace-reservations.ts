import type { ReservationId } from "@carl/core";
import { ledgerEntries } from "@carl/db";
import { sql } from "drizzle-orm";

/** The IDs come from the selected workspace's Durable Object ledger. */
export function workspaceReservations(ids: readonly ReservationId[]) {
  return sql`${ledgerEntries.reservationId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
}
