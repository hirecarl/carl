import {
  ValidationError,
  auditRow,
  memberId,
  microUsd,
  modelSpec,
  reservationId,
  taskId,
} from "@carl/core";
import type {
  Ledger,
  LedgerAccount,
  LedgerEntry,
  LedgerFilter,
  MemberId,
  TaskId,
  WorkspaceId,
} from "@carl/core";
import type { Agent } from "agents";
import { z } from "zod";

const ledgerRow = z.object({
  kind: z.enum(["reserve", "settle", "release"]),
  idempotencyKey: z.string().min(1),
  amount: z.int().nonnegative().transform(microUsd),
  reservationId,
  memberId,
  taskId,
  spendKind: z.enum(["model", "sandbox", "tool"]),
  priceTableVersion: z.string().min(1),
  createdAt: z.int().nonnegative(),
});
const usageRow = ledgerRow
  .extend({ modelSpec: z.string().nullable() })
  .transform(({ modelSpec: value, ...entry }) =>
    value === null ? entry : { ...entry, modelSpec: modelSpec.parse(JSON.parse(value)) },
  );

export class WorkspaceLedger implements Ledger {
  constructor(
    private readonly workspace: WorkspaceId,
    private readonly sql: Agent<Env>["sql"],
  ) {
    sql`CREATE TABLE IF NOT EXISTS ledger_entries (
      idempotency_key TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('reserve', 'settle', 'release')),
      amount_micro_usd INTEGER NOT NULL CHECK (amount_micro_usd >= 0),
      reservation_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      spend_kind TEXT NOT NULL,
      price_table_version TEXT NOT NULL,
      model_spec TEXT,
      created_at INTEGER NOT NULL
    )`;
    sql`CREATE INDEX IF NOT EXISTS ledger_reservation ON ledger_entries (reservation_id)`;
    sql`CREATE INDEX IF NOT EXISTS ledger_created_at ON ledger_entries (created_at)`;
    if (!sql`PRAGMA table_info(ledger_entries)`.some(({ name }) => name === "model_spec")) {
      sql`DROP VIEW IF EXISTS ledger_rows`;
      sql`ALTER TABLE ledger_entries ADD COLUMN model_spec TEXT`;
    }
    sql`CREATE INDEX IF NOT EXISTS ledger_member_task ON ledger_entries (member_id, task_id)`;
    sql`CREATE VIEW IF NOT EXISTS ledger_rows AS SELECT rowid AS id,
      idempotency_key AS idempotencyKey, kind, amount_micro_usd AS amount,
      reservation_id AS reservationId, member_id AS memberId, task_id AS taskId,
      spend_kind AS spendKind, price_table_version AS priceTableVersion, created_at AS createdAt,
      model_spec AS modelSpec
      FROM ledger_entries`;
    sql`CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger_entries
      BEGIN SELECT RAISE(ABORT, 'ledger entries are append only'); END`;
    sql`CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger_entries
      BEGIN SELECT RAISE(ABORT, 'ledger entries are append only'); END`;
  }

  append(account: LedgerAccount, entry: LedgerEntry): Promise<void> {
    this.checkAccount(account);
    if (!("reservationId" in entry)) {
      throw new ValidationError("The workspace ledger records usage only");
    }
    this.sql`INSERT INTO ledger_entries (
      idempotency_key, kind, amount_micro_usd, reservation_id, member_id, task_id, spend_kind,
      price_table_version, created_at, model_spec
    ) VALUES (
      ${entry.idempotencyKey}, ${entry.kind}, ${entry.amount}, ${entry.reservationId},
      ${entry.memberId}, ${entry.taskId}, ${entry.spendKind}, ${entry.priceTableVersion}, ${entry.createdAt},
      ${entry.modelSpec ? JSON.stringify(entry.modelSpec) : null}
    ) ON CONFLICT (idempotency_key) DO NOTHING`;
    return Promise.resolve();
  }

  entries(account: LedgerAccount, filter: LedgerFilter): Promise<readonly LedgerEntry[]> {
    this.checkAccount(account);
    const from = filter.from ?? 0;
    const until = filter.until ?? Number.MAX_SAFE_INTEGER;
    // Separate statements so each one can use its own index.
    const rows =
      filter.reservationId === undefined
        ? this.sql`SELECT * FROM ledger_rows
          WHERE createdAt >= ${from} AND createdAt < ${until} ORDER BY id`
        : this.sql`SELECT * FROM ledger_rows WHERE reservationId = ${filter.reservationId}
          AND createdAt >= ${from} AND createdAt < ${until} ORDER BY id`;
    return Promise.resolve(usageRow.array().parse(rows));
  }

  balance(account: LedgerAccount) {
    this.checkAccount(account);
    return Promise.resolve(microUsd(0));
  }

  reservationIds({ member, tasks }: { member?: MemberId; tasks: readonly TaskId[] }) {
    if (!tasks.length) return [];
    const selected = JSON.stringify(tasks);
    const rows =
      member === undefined
        ? this.sql`SELECT DISTINCT reservation_id AS id FROM ledger_entries
          WHERE kind = 'reserve' AND task_id IN (SELECT value FROM json_each(${selected}))`
        : this.sql`SELECT DISTINCT reservation_id AS id FROM ledger_entries
          WHERE kind = 'reserve' AND member_id = ${member}
            AND task_id IN (SELECT value FROM json_each(${selected}))`;
    return rows.map(({ id }) => reservationId.parse(id));
  }

  /** What a member's tasks with this ID prefix settled, plus what they still hold. */
  spentOn(member: MemberId, prefix: string) {
    const [row] = this.sql`SELECT COALESCE(SUM(amount_micro_usd), 0) AS amount
      FROM ledger_entries AS entry
      WHERE member_id = ${member} AND task_id >= ${prefix} AND task_id < ${`${prefix}\uffff`}
        AND (kind = 'settle' OR (kind = 'reserve' AND NOT EXISTS (
          SELECT 1 FROM ledger_entries AS closed
          WHERE closed.reservation_id = entry.reservation_id AND closed.kind <> 'reserve')))`;
    return ledgerRow.pick({ amount: true }).parse(row).amount;
  }

  paidSettlementKeys(since: number) {
    const entries = this.sql`
      SELECT idempotencyKey FROM ledger_rows
      WHERE kind = 'settle' AND amount > 0 AND createdAt > ${since}
    `;
    return ledgerRow
      .pick({ idempotencyKey: true })
      .array()
      .parse(entries)
      .map(({ idempotencyKey }) => idempotencyKey);
  }

  auditSpend(since: number, limit: number) {
    const entries = this.sql`
      SELECT 'task:' || json_array(taskId, memberId) AS id, memberId AS actor,
        max(createdAt) AS at, sum(amount) AS amount
      FROM ledger_rows
      WHERE kind = 'settle' AND amount > 0 AND createdAt > ${since}
      GROUP BY taskId, memberId ORDER BY at DESC, id DESC LIMIT ${limit}
    `;
    return auditRow.array().parse(
      entries.map(({ amount, ...entry }) => ({
        ...entry,
        link: null,
        detail: { kind: "settled", amount, spendKind: null },
      })),
    );
  }

  private checkAccount(account: LedgerAccount) {
    if (account !== this.workspace) throw new ValidationError("Workspace ledger account mismatch");
  }
}
