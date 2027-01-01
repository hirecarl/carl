import {
  ValidationError,
  auditRow,
  memberId,
  microUsd,
  modelSpec,
  reservationId,
  taskId,
} from "@carl/core";
import type { MicroUsd, OrgId, TaskReceipt } from "@carl/core";
import { createDb, ledgerEntries } from "@carl/db";
import { buildReceipt } from "@carl/metering";
import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

/** An audit row's place in a newest-first list. */
interface LedgerCursorAt {
  readonly at: number;
  readonly id: string;
}

interface LedgerCursor {
  readonly createdAt: number;
  readonly id: string;
}

/** A page of rows older than `before`, or the rows just newer than `after`. Newest first. */
interface LedgerPage {
  readonly limit: number;
  readonly before?: LedgerCursor;
  readonly after?: LedgerCursor;
}

const rows = z.array(
  z.object({
    id: z.string().min(1),
    createdAt: z.int().nonnegative(),
    kind: z.enum(["topup", "reserve", "settle", "release", "refund", "grant", "expire"]),
    amount: z.int().nonnegative().transform(microUsd),
    memberId: memberId.nullable(),
    taskId: taskId.nullable(),
    reservationId: reservationId.nullable(),
    spendKind: z.enum(["model", "sandbox", "tool"]).nullable(),
    idempotencyKey: z.string(),
    priceTableVersion: z.string().nullable(),
    modelSpec: modelSpec.nullable(),
    inputTokens: z.int().nonnegative().nullable(),
    outputTokens: z.int().nonnegative().nullable(),
  }),
);

const selection = {
  id: ledgerEntries.id,
  createdAt: ledgerEntries.createdAt,
  kind: ledgerEntries.kind,
  amount: ledgerEntries.amount,
  memberId: ledgerEntries.memberId,
  taskId: ledgerEntries.taskId,
  reservationId: ledgerEntries.reservationId,
  spendKind: ledgerEntries.spendKind,
  idempotencyKey: ledgerEntries.idempotencyKey,
  priceTableVersion: ledgerEntries.priceTableVersion,
  modelSpec: ledgerEntries.modelSpec,
  inputTokens: ledgerEntries.inputTokens,
  outputTokens: ledgerEntries.outputTokens,
};

/** Top-ups fund the whole org. A settlement must also be present in the selected workspace's ledger. */
export async function auditSpend(
  database: D1Database,
  org: OrgId,
  since: number,
  workspaceKeys: readonly string[],
  limit: number,
  page: { readonly until?: number; readonly before?: LedgerCursorAt | undefined } = {},
) {
  const {
    id,
    createdAt,
    kind,
    amount,
    spendKind,
    taskId: task,
    memberId: actor,
    orgId,
    idempotencyKey,
  } = ledgerEntries;
  const byTask = sql`${kind} = 'settle' AND ${task} IS NOT NULL`;
  const rowId = sql<string>`CASE WHEN ${byTask} THEN 'task:' || json_array(${task}, ${actor})
    ELSE 'spend:' || ${id} END`;
  const at = sql<number>`max(${createdAt})`;
  const entries = await createDb(database)
    .select({
      id: rowId,
      at,
      kind,
      actor,
      amount: sql<number>`sum(${amount})`,
      spendKind: sql`CASE WHEN ${byTask} THEN NULL ELSE ${spendKind} END`,
    })
    .from(ledgerEntries)
    .where(
      and(
        eq(orgId, org),
        gt(createdAt, since),
        page.until === undefined ? undefined : lt(createdAt, page.until),
        or(
          eq(kind, "topup"),
          and(
            eq(kind, "settle"),
            gt(amount, 0),
            sql`${idempotencyKey} IN (SELECT value FROM json_each(${JSON.stringify(workspaceKeys)}))`,
          ),
        ),
      ),
    )
    .groupBy(rowId, kind, actor)
    .having(page.before && sql`(${at}, ${rowId}) < (${page.before.at}, ${page.before.id})`)
    .orderBy(desc(at), desc(rowId))
    .limit(limit)
    .all();
  return auditRow.array().parse(
    entries.map(({ kind, amount, spendKind, ...entry }) => ({
      ...entry,
      link: null,
      detail: kind === "topup" ? { kind, amount } : { kind: "settled", amount, spendKind },
    })),
  );
}

export async function orgLedger(
  db: ReturnType<typeof createDb>,
  orgId: OrgId,
  { limit, before, after }: LedgerPage,
) {
  const { id, orgId: organization, createdAt } = ledgerEntries;
  const result = rows.safeParse(
    await db
      .select(selection)
      .from(ledgerEntries)
      .where(
        and(
          eq(organization, orgId),
          before &&
            or(
              lt(createdAt, before.createdAt),
              and(eq(createdAt, before.createdAt), lt(id, before.id)),
            ),
          after &&
            or(
              gt(createdAt, after.createdAt),
              and(eq(createdAt, after.createdAt), gt(id, after.id)),
            ),
        ),
      )
      .orderBy(...(after ? [asc(createdAt), asc(id)] : [desc(createdAt), desc(id)]))
      .limit(limit + 1)
      .all(),
  );
  if (!result.success) throw new ValidationError("Invalid organization ledger data");
  const more = result.data.length > limit;
  // Fewer than a page of newer rows: that is the first page, so show it whole.
  if (after && !more) return orgLedger(db, orgId, { limit });
  const page = result.data.slice(0, limit);
  const entries = after ? page.reverse() : page;
  const first = entries.at(0);
  const last = entries.at(-1);
  // Coming from a newer page means there is one; coming from an older page means the same.
  const hasNewer = after !== undefined || before !== undefined;
  const hasOlder = after !== undefined || more;
  return {
    entries,
    older: hasOlder ? last && cursorOf(last) : undefined,
    newer: hasNewer ? first && cursorOf(first) : undefined,
  };
}

const cursorOf = ({ id, createdAt }: LedgerCursor): LedgerCursor => ({ id, createdAt });

type LedgerRow = z.infer<typeof rows>[number];

export type ActivityItem =
  | {
      readonly type: "task";
      readonly id: string;
      readonly at: number;
      readonly receipt: TaskReceipt;
    }
  | {
      readonly type: "topup" | "grant" | "expire" | "refund";
      readonly id: string;
      readonly at: number;
      readonly amount: MicroUsd;
    };

const taskEntry = z
  .object({
    kind: z.enum(["reserve", "settle", "release"]),
    amount: z.number().transform(microUsd),
    createdAt: z.number(),
    idempotencyKey: z.string(),
    reservationId,
    memberId,
    taskId,
    spendKind: z.enum(["model", "sandbox", "tool"]),
    priceTableVersion: z.string(),
    modelSpec: modelSpec.nullable(),
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
  })
  .transform(({ inputTokens, outputTokens, modelSpec: spec, ...entry }) => ({
    ...entry,
    ...(spec && { modelSpec: spec }),
    ...(inputTokens !== null &&
      outputTokens !== null && {
        tokens: { input: inputTokens, output: outputTokens },
      }),
  }));

/**
 * One page of an organization's usage: a receipt per task (the same one customers get in
 * Slack), plus top-ups, monthly grants, expiries and refunds as their own items. A task sits
 * where its newest row falls, so other pages never repeat it, and tasks with nothing settled
 * yet are left out.
 */
export async function orgActivity(
  db: ReturnType<typeof createDb>,
  orgId: OrgId,
  page: LedgerPage & { readonly feeBps: number },
) {
  const { entries, older, newer } = await orgLedger(db, orgId, page);
  const top = entries.at(0);
  const taskIds = [...new Set(entries.flatMap((row) => (row.taskId ? [row.taskId] : [])))];
  const history = await taskRows(db, orgId, taskIds);
  const items: ActivityItem[] = [];
  const seen = new Set<string>();
  for (const row of entries) {
    const { kind } = row;
    if (kind === "topup" || kind === "grant" || kind === "expire" || kind === "refund") {
      if (!row.taskId)
        items.push({ type: kind, id: row.id, at: row.createdAt, amount: row.amount });
      continue;
    }
    if (!row.taskId || seen.has(row.taskId)) continue;
    seen.add(row.taskId);
    const all = history.get(row.taskId) ?? [];
    // A task with a row above this page's newest row belongs to a newer page.
    const shownNewer =
      top &&
      all.some(
        (other) =>
          other.createdAt > top.createdAt ||
          (other.createdAt === top.createdAt && other.id > top.id),
      );
    if (shownNewer) continue;
    const receipt = buildReceipt(
      all
        .flatMap((other) => {
          const parsed = taskEntry.safeParse(other);
          return parsed.success ? [parsed.data] : [];
        })
        .reverse(),
      page.feeBps,
    );
    if (receipt) items.push({ type: "task", id: row.taskId, at: row.createdAt, receipt });
  }
  return { items, older, newer };
}

async function taskRows(db: ReturnType<typeof createDb>, orgId: OrgId, taskIds: readonly string[]) {
  const result = rows.safeParse(
    await db
      .select(selection)
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.orgId, orgId), inArray(ledgerEntries.taskId, [...taskIds])))
      .orderBy(desc(ledgerEntries.createdAt), desc(ledgerEntries.id))
      .all(),
  );
  if (!result.success) throw new ValidationError("Invalid organization ledger data");
  const byTask = new Map<string, LedgerRow[]>();
  for (const row of result.data) {
    if (row.taskId) byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), row]);
  }
  return byTask;
}
