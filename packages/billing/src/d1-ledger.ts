import {
  InsufficientFundsError,
  ReservationError,
  ValidationError,
  addMicroUsd,
  memberId,
  microUsd,
  modelSpec,
  reservationId,
  taskId,
} from "@carl/core";
import type {
  CreditBalances,
  Ledger,
  LedgerAccount,
  LedgerEntry,
  LedgerFilter,
  MemberId,
  MicroUsd,
  OrgId,
  ReservationId,
  SpendKind,
  TaskId,
} from "@carl/core";
import { balances, createDb, ledgerEntries } from "@carl/db";
import { clampSettlement } from "@carl/metering";
import { and, asc, desc, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { workspaceReservations } from "./workspace-reservations.js";

const amount = z.int().nonnegative().transform(microUsd);
const entryFields = z.object({
  idempotencyKey: z.string(),
  amount,
  createdAt: z.int(),
});
const tokenColumn = z.int().nonnegative().nullish();
const ledgerRows = z
  .discriminatedUnion("kind", [
    entryFields.extend({ kind: z.enum(["topup", "refund", "grant", "expire"]) }),
    entryFields.extend({
      kind: z.enum(["reserve", "settle", "release"]),
      reservationId,
      memberId,
      taskId,
      spendKind: z.enum(["model", "sandbox", "tool"]),
      priceTableVersion: z.string(),
      modelSpec: modelSpec.nullish(),
      inputTokens: tokenColumn,
      outputTokens: tokenColumn,
    }),
  ])
  .array()
  .transform((entries) =>
    entries.map((row) => {
      if (!("spendKind" in row)) return row;
      // The two token columns read back as one count, only when both are set.
      const { inputTokens, outputTokens, modelSpec: spec, ...entry } = row;
      return {
        ...entry,
        ...(spec && { modelSpec: spec }),
        ...(typeof inputTokens === "number" &&
          typeof outputTokens === "number" && {
            tokens: { input: inputTokens, output: outputTokens },
          }),
      };
    }),
  );
const balanceRow = z.object({ included: amount, purchased: amount });

function readRow<Output>(schema: z.ZodType<Output>, row: unknown): Output {
  const result = schema.safeParse(row);
  if (!result.success) throw new ValidationError("Invalid billing ledger data");
  return result.data;
}

function isLowBalance(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("CHECK constraint failed: balances_non_negative") ||
    error.message.includes("CHECK constraint failed: balances_included_non_negative") ||
    isLowBalance(error.cause)
  );
}

// SQL for the amount and the included part of a new ledger row. ?2 is the org, ?4 the entry
// amount and ?5 the reservation. The buckets are read in the same batch that writes them, so
// concurrent writers cannot split a reservation from a stale balance.
const includedBalance = "COALESCE((SELECT included_micro_usd FROM balances WHERE org_id = ?2), 0)";

// A hold that outlived its cycle gets none of its unused included credits back: they expired.
const unusedIncluded = `COALESCE((
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM ledger_entries x WHERE x.org_id = ?2 AND x.kind = 'expire' AND x.rowid > h.rowid
    ) THEN 0
    ELSE h.included_micro_usd - MIN(h.included_micro_usd, ?4)
  END
  FROM ledger_entries h WHERE h.org_id = ?2 AND h.reservation_id = ?5 AND h.kind = 'reserve'
), 0)`;

// True while the invoice's grant (?5) is the organization's newest. A restore of its credits is
// not a new cycle.
const noNewerGrant = `NOT EXISTS (
  SELECT 1 FROM ledger_entries n
  WHERE n.org_id = ?2 AND n.kind = 'grant' AND n.idempotency_key NOT LIKE 'restore:%'
    AND n.rowid > (SELECT rowid FROM ledger_entries WHERE org_id = ?2 AND idempotency_key = ?5)
)`;

// What clawbacks of one invoice took so far: the rows keyed `family` or `family:<refunded>`.
const takenBack = (family: string) => `COALESCE((
  SELECT SUM(amount_micro_usd) FROM ledger_entries
  WHERE org_id = ?2 AND kind = 'expire'
    AND (idempotency_key = ${family} OR substr(idempotency_key, 1, length(${family}) + 1) = ${family} || ':')
), 0)`;

function rowValues(kind: LedgerEntry["kind"]): { amount: string; included: string } {
  switch (kind) {
    case "topup":
    case "refund":
      return { amount: "?4", included: "0" };
    case "grant":
      return { amount: "?4", included: "?4" };
    case "expire":
      return { amount: includedBalance, included: includedBalance };
    case "reserve":
      return { amount: "?4", included: `MIN(${includedBalance}, ?4)` };
    case "settle":
    case "release":
      return { amount: "?4", included: unusedIncluded };
  }
}

// How a ledger row moves the two buckets, read back from the row that was just written.
function bucketMoves(kind: LedgerEntry["kind"]): {
  from: string;
  included: string;
  purchased: string;
} {
  const own = "ledger_entries e";
  switch (kind) {
    case "topup":
      return { from: own, included: "0", purchased: "e.amount_micro_usd" };
    case "refund":
      return { from: own, included: "0", purchased: "-e.amount_micro_usd" };
    case "grant":
      return { from: own, included: "e.amount_micro_usd", purchased: "0" };
    case "expire":
      return { from: own, included: "-e.amount_micro_usd", purchased: "0" };
    case "reserve":
      return {
        from: own,
        included: "-e.included_micro_usd",
        purchased: "-(e.amount_micro_usd - e.included_micro_usd)",
      };
    case "settle":
    case "release":
      return {
        from: `${own} JOIN ledger_entries h
          ON h.org_id = e.org_id AND h.reservation_id = e.reservation_id AND h.kind = 'reserve'`,
        included: "e.included_micro_usd",
        purchased: `h.amount_micro_usd - e.amount_micro_usd
          - (h.included_micro_usd - MIN(h.included_micro_usd, e.amount_micro_usd))`,
      };
  }
}

interface Renewal {
  readonly eventId: string;
  /** The paid invoice this cycle's credits belong to. Replays of it change nothing. */
  readonly invoiceId: string;
  readonly amount: MicroUsd;
  readonly createdAt: number;
}

/** All balance changes and ledger inserts share the same D1 transaction. */
export class D1LedgerRepository implements Ledger {
  private readonly db: ReturnType<typeof createDb>;

  constructor(private readonly d1: D1Database) {
    this.db = createDb(d1);
  }

  async append(account: LedgerAccount, entry: LedgerEntry): Promise<void> {
    if (entry.kind === "expire") {
      throw new ValidationError("Included credits expire through renewIncluded");
    }
    await this.validate(account, entry);
    try {
      await this.d1.batch([this.insertEntry(account, entry), this.updateBalance(account, entry)]);
    } catch (error) {
      if (isLowBalance(error)) throw new InsufficientFundsError();
      throw error;
    }
  }

  /** Both buckets together. */
  async balance(account: LedgerAccount): Promise<MicroUsd> {
    return (await this.balances(account)).total;
  }

  async balances(account: LedgerAccount): Promise<CreditBalances> {
    const row = await this.db
      .select({ included: balances.included, purchased: balances.purchased })
      .from(balances)
      .where(eq(balances.orgId, account))
      .get();
    const { included, purchased } =
      row === undefined
        ? { included: microUsd(0), purchased: microUsd(0) }
        : readRow(balanceRow, row);
    return { included, purchased, total: addMicroUsd(included, purchased) };
  }

  async entries(account: LedgerAccount, filter: LedgerFilter): Promise<readonly LedgerEntry[]> {
    const rows = await this.db
      .select()
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.orgId, account),
          filter.from === undefined ? undefined : gte(ledgerEntries.createdAt, filter.from),
          filter.until === undefined ? undefined : lt(ledgerEntries.createdAt, filter.until),
          filter.reservationId === undefined
            ? undefined
            : eq(ledgerEntries.reservationId, filter.reservationId),
        ),
      )
      .orderBy(asc(ledgerEntries.createdAt), asc(ledgerEntries.id));
    return readRow(ledgerRows, rows);
  }

  /** Coding server jobs or tool calls reserved since `since`, whoever paid for them. */
  async spendCountSince(account: OrgId, kind: SpendKind, since: number): Promise<number> {
    const row = await this.db
      .select({ jobs: sql<number>`count(*)` })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.orgId, account),
          eq(ledgerEntries.kind, "reserve"),
          eq(ledgerEntries.spendKind, kind),
          gte(ledgerEntries.createdAt, since),
        ),
      )
      .get();
    return row?.jobs ?? 0;
  }

  /** Every usage row of one task, for its receipt. */
  async taskEntries(
    account: OrgId,
    task: TaskId,
    reservations: readonly ReservationId[],
  ): Promise<readonly LedgerEntry[]> {
    if (reservations.length === 0) return [];
    const rows = await this.db
      .select()
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.orgId, account),
          eq(ledgerEntries.taskId, task),
          workspaceReservations(reservations),
        ),
      )
      .orderBy(asc(ledgerEntries.createdAt), asc(ledgerEntries.id));
    return readRow(ledgerRows, rows);
  }

  /** The usage rows of a member's latest tasks that have settled, for the receipts list. */
  async recentTaskEntries(
    account: OrgId,
    member: MemberId,
    limit: number,
    reservations: (tasks: readonly TaskId[]) => readonly ReservationId[],
  ): Promise<readonly LedgerEntry[]> {
    const {
      id,
      orgId,
      memberId,
      kind,
      taskId: task,
      reservationId: reservation,
      createdAt,
    } = ledgerEntries;
    const scope = and(eq(orgId, account), eq(memberId, member));
    const tasks = new Set<TaskId>();
    const pageSize = 50;
    let cursor: { id: string; at: number } | undefined;
    // Rank tasks by their latest workspace settlement. The newest settlement for a shared task
    // ID can belong to another workspace, so verify each reservation before counting the task.
    while (tasks.size < limit) {
      const page = await this.db
        .select({ id, at: createdAt, task, reservation })
        .from(ledgerEntries)
        .where(
          and(
            scope,
            eq(kind, "settle"),
            // Channel learning is workspace spend that no member asked for.
            sql`${task} NOT LIKE 'knowledge:%'`,
            cursor && sql`(${createdAt}, ${id}) < (${cursor.at}, ${cursor.id})`,
          ),
        )
        .orderBy(desc(createdAt), desc(id))
        .limit(pageSize)
        .all();
      const candidates = page.map((row) => ({ ...row, task: taskId.parse(row.task) }));
      const local = new Set(reservations([...new Set(candidates.map((row) => row.task))]));
      for (const row of candidates) {
        if (row.reservation !== null && local.has(reservationId.parse(row.reservation))) {
          tasks.add(row.task);
          if (tasks.size === limit) break;
        }
      }
      if (page.length < pageSize) break;
      cursor = page.at(-1);
    }
    if (tasks.size === 0) return [];
    const rows = await this.db
      .select()
      .from(ledgerEntries)
      .where(
        and(
          scope,
          sql`${task} IN (SELECT value FROM json_each(${JSON.stringify([...tasks])}))`,
          workspaceReservations(reservations([...tasks])),
        ),
      )
      .orderBy(asc(createdAt), asc(id));
    return readRow(ledgerRows, rows);
  }

  async recordStripeTopUp(account: OrgId, eventId: string, entry: LedgerEntry): Promise<void> {
    if (entry.kind !== "topup") throw new ValidationError("Expected a top-up entry");
    await this.d1.batch([
      this.recordEvent(eventId, entry.createdAt),
      this.insertEntry(account, entry, true),
      this.updateBalance(account, entry),
    ]);
  }

  /**
   * Starts a paid billing cycle: wipes what is left of the included credits, then grants the new
   * amount, in one batch keyed by the invoice. A replay of the invoice, or of its event, does nothing.
   */
  async renewIncluded(account: OrgId, renewal: Renewal): Promise<void> {
    const { eventId, invoiceId, createdAt } = renewal;
    const expire: LedgerEntry = {
      kind: "expire",
      amount: microUsd(0),
      idempotencyKey: `expire:${invoiceId}`,
      createdAt,
    };
    const grant: LedgerEntry = {
      kind: "grant",
      amount: renewal.amount,
      idempotencyKey: `grant:${invoiceId}`,
      createdAt,
    };
    await this.d1.batch([
      this.recordEvent(eventId, createdAt),
      this.insertEntry(account, expire, true),
      this.updateBalance(account, expire),
      this.insertEntry(account, grant, true),
      this.updateBalance(account, grant),
    ]);
  }

  /** Whether this invoice's cycle already started: its grant is in the ledger. */
  async renewed(account: OrgId, invoiceId: string): Promise<boolean> {
    const row = await this.db
      .select({ id: ledgerEntries.id })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.orgId, account),
          eq(ledgerEntries.idempotencyKey, `grant:${invoiceId}`),
        ),
      )
      .get();
    return row !== undefined;
  }

  /**
   * Takes back included credits after a refund or dispute on the payment that granted them.
   * Without `share` it takes what is left; with it, only that share of the grant (`refunded`
   * out of `total` cents, cumulative, so repeated partial refunds add up) minus what earlier
   * clawbacks of the invoice already took. Never goes below zero. It only acts when that
   * invoice's grant is the newest one, so an old cycle's refund cannot wipe a newer cycle's
   * credits. A clawback that takes nothing leaves no row, so it cannot expire a hold. Keyed by
   * the invoice (and the refunded total), so a replay does nothing.
   */
  async clawbackIncluded(
    account: OrgId,
    clawback: {
      readonly eventId: string;
      readonly invoiceId: string;
      readonly createdAt: number;
      readonly share?: { readonly refunded: number; readonly total: number };
    },
  ): Promise<void> {
    const { eventId, invoiceId, createdAt, share } = clawback;
    const family = `clawback:${invoiceId}`;
    const key = share ? `${family}:${String(share.refunded)}` : family;
    const entry: LedgerEntry = {
      kind: "expire",
      amount: microUsd(0),
      idempotencyKey: key,
      createdAt,
    };
    // What the grant's share is worth, less what this invoice's earlier clawbacks took.
    const owed = share
      ? `((SELECT amount_micro_usd FROM ledger_entries WHERE org_id = ?2 AND idempotency_key = ?5)
          * ?6 / ?7) - ${takenBack("?8")}`
      : includedBalance;
    const take = this.d1
      .prepare(
        `
      INSERT INTO ledger_entries (
        id, org_id, kind, amount_micro_usd, included_micro_usd, idempotency_key, created_at
      )
      SELECT ?1, ?2, 'expire', v.remaining, v.remaining, ?3, ?4
      FROM (
        SELECT CASE
          WHEN EXISTS (SELECT 1 FROM ledger_entries g WHERE g.org_id = ?2 AND g.idempotency_key = ?5)
           AND ${noNewerGrant}
          THEN MAX(0, MIN(${includedBalance}, ${owed}))
          ELSE 0
        END AS remaining
      ) v
      WHERE v.remaining > 0
      ON CONFLICT (org_id, idempotency_key) DO NOTHING
    `,
      )
      .bind(
        crypto.randomUUID(),
        account,
        key,
        createdAt,
        `grant:${invoiceId}`,
        ...(share ? [share.refunded, share.total, family] : []),
      );
    await this.d1.batch([
      this.recordEvent(eventId, createdAt),
      take,
      this.updateBalance(account, entry),
    ]);
  }

  /**
   * Gives back the included credits clawbacks took from an invoice's cycle, after a won dispute.
   * Only while that cycle's grant is still the newest, and once: keyed by the invoice.
   */
  async restoreIncluded(
    account: OrgId,
    restore: { readonly eventId: string; readonly invoiceId: string; readonly createdAt: number },
  ): Promise<void> {
    const { eventId, invoiceId, createdAt } = restore;
    const key = `restore:${invoiceId}`;
    const entry: LedgerEntry = {
      kind: "grant",
      amount: microUsd(0),
      idempotencyKey: key,
      createdAt,
    };
    const give = this.d1
      .prepare(
        `
      INSERT INTO ledger_entries (
        id, org_id, kind, amount_micro_usd, included_micro_usd, idempotency_key, created_at
      )
      SELECT ?1, ?2, 'grant', v.taken, v.taken, ?3, ?4
      FROM (
        SELECT CASE WHEN ${noNewerGrant} THEN ${takenBack("?6")} ELSE 0 END AS taken
      ) v
      WHERE v.taken > 0
      ON CONFLICT (org_id, idempotency_key) DO NOTHING
    `,
      )
      .bind(
        crypto.randomUUID(),
        account,
        key,
        createdAt,
        `grant:${invoiceId}`,
        `clawback:${invoiceId}`,
      );
    await this.d1.batch([
      this.recordEvent(eventId, createdAt),
      give,
      this.updateBalance(account, entry),
    ]);
  }

  private recordEvent(eventId: string, processedAt: number): D1PreparedStatement {
    return this.d1
      .prepare(
        "INSERT INTO stripe_events (event_id, processed_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
      )
      .bind(eventId, processedAt);
  }

  private async validate(account: LedgerAccount, entry: LedgerEntry): Promise<void> {
    if (entry.kind !== "settle" && entry.kind !== "release") return;
    const entries = await this.entries(account, { reservationId: entry.reservationId });
    const hold = entries.find((candidate) => candidate.kind === "reserve");
    if (!hold) throw new ReservationError("Reservation was not found");
    if (entry.kind === "release" && entry.amount !== 0) {
      throw new ValidationError("Release amount must be zero");
    }
    if (clampSettlement(hold.amount, entry.amount).overrun > 0) {
      throw new ReservationError("Settlement exceeds reservation");
    }
  }

  private insertEntry(
    account: LedgerAccount,
    entry: LedgerEntry,
    afterEvent = false,
  ): D1PreparedStatement {
    const usage = "reservationId" in entry ? entry : undefined;
    const values = rowValues(entry.kind);
    return this.d1
      .prepare(
        `
      INSERT INTO ledger_entries (
        id, org_id, kind, amount_micro_usd, included_micro_usd, reservation_id, member_id,
        task_id, spend_kind, idempotency_key, price_table_version, created_at, input_tokens,
        output_tokens, model_spec
      )
      SELECT ?1, ?2, ?3, ${values.amount}, ${values.included}, ?5, ?6, ?7, ?8, ?9, ?10, ?11,
        ?13, ?14, ?15
      WHERE ?12 = 0 OR changes() = 1
      ON CONFLICT (org_id, idempotency_key) DO NOTHING
    `,
      )
      .bind(
        crypto.randomUUID(),
        account,
        entry.kind,
        entry.amount,
        usage?.reservationId ?? null,
        usage?.memberId ?? null,
        usage?.taskId ?? null,
        usage?.spendKind ?? null,
        entry.idempotencyKey,
        usage?.priceTableVersion ?? null,
        entry.createdAt,
        Number(afterEvent),
        usage?.tokens?.input ?? null,
        usage?.tokens?.output ?? null,
        usage?.modelSpec ? JSON.stringify(usage.modelSpec) : null,
      );
  }

  private updateBalance(account: LedgerAccount, entry: LedgerEntry): D1PreparedStatement {
    // changes() comes from the preceding ledger insert. A replay has no balance effect.
    const moves = bucketMoves(entry.kind);
    return this.d1
      .prepare(
        `
      INSERT INTO balances (org_id, included_micro_usd, purchased_micro_usd)
      SELECT ?1,
        COALESCE((SELECT included_micro_usd FROM balances WHERE org_id = ?1), 0) + (${moves.included}),
        COALESCE((SELECT purchased_micro_usd FROM balances WHERE org_id = ?1), 0) + (${moves.purchased})
      FROM ${moves.from}
      WHERE e.org_id = ?1 AND e.idempotency_key = ?2 AND changes() = 1
      ON CONFLICT (org_id) DO UPDATE SET
        included_micro_usd = excluded.included_micro_usd,
        purchased_micro_usd = excluded.purchased_micro_usd
    `,
      )
      .bind(account, entry.idempotencyKey);
  }
}
