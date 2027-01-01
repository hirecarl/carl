import {
  InsufficientFundsError,
  ReservationError,
  ValidationError,
  memberId,
  microUsd,
  orgId,
  reservationId,
  taskId,
  workspaceId,
} from "@carl/core";
import type { LedgerEntry, OrgId, SpendRequest } from "@carl/core";
import { createDb } from "@carl/db";
import { signStripeWebhook, stripeCheckoutEvent } from "@carl/testing";
import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { expect, it } from "vitest";
import {
  D1LedgerRepository,
  auditSpend,
  dailyOrgSpend,
  HostedBillingGate,
  handleStripeWebhook,
  orgActivity,
  orgLedger,
  orgSpendSinceTopUp,
  taskCharges,
  usageExport,
} from "../src/index.js";
import type { StripeTopUp } from "../src/index.js";

const request: SpendRequest = {
  workspaceId: workspaceId.parse("team"),
  memberId: memberId.parse("member"),
  taskId: taskId.parse("task"),
  kind: "model",
  maxCost: microUsd(80),
};
const stripe = new Stripe("sk_test_fixture", { httpClient: Stripe.createFetchHttpClient() });
const secret = "whsec_fixture";
const url = "https://example.test/webhooks/stripe";
const ledger = new D1LedgerRepository(env.DB);

async function seed(name: string, available = 0) {
  const org = orgId.parse(name);
  await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, ?)").bind(org, 0).run();
  if (available) {
    await ledger.append(org, {
      kind: "topup",
      amount: microUsd(available),
      idempotencyKey: "start",
      createdAt: 0,
    });
  }
  return org;
}

function hosted(account: OrgId): HostedBillingGate {
  return new HostedBillingGate({
    orgId: account,
    ledger,
    feeBps: 1_000,
    logger: {
      error() {
        /* Only unexpected overruns are logged. */
      },
    },
  });
}

it("sums fee-inclusive settlements only for the selected tasks and organization", async () => {
  const account = await seed("task-charges", 1_000);
  const other = await seed("task-charges-other", 1_000);
  const gate = hosted(account);
  const reservations = [];
  for (const [billing, amount, kind] of [
    [gate, 40, "model"],
    [gate, 20, "tool"],
    [hosted(other), 60, "model"],
  ] as const) {
    const hold = await billing.reserve({ ...request, kind });
    await billing.settle(hold.id, microUsd(amount));
    reservations.push(hold.id);
  }
  const openId = taskId.parse("open");
  await gate.reserve({ ...request, taskId: openId });
  const ownId = taskId.parse("own-key");
  const own = await gate.reserve({ ...request, taskId: ownId, maxCost: microUsd(0) });
  await gate.settle(own.id, microUsd(0));
  const unrelated = await gate.reserve({ ...request, taskId: taskId.parse("unrelated") });
  await gate.settle(unrelated.id, microUsd(20));
  const tasks = Array.from({ length: 120 }, (_, index) =>
    taskId.parse(`activity-${String(index)}`),
  );
  await expect(
    taskCharges(env.DB, account, [...tasks, openId, ownId, request.taskId], reservations),
  ).resolves.toEqual(new Map([[request.taskId, microUsd(66)]]));
  await expect(taskCharges(env.DB, account, [], reservations)).resolves.toEqual(new Map());
});

const webhook = {
  stripe,
  webhookSecret: secret,
  credit: (account: OrgId, payment: StripeTopUp) => hosted(account).credit(payment),
};

async function deliver(event: object | string, signingSecret = secret): Promise<Response> {
  return handleStripeWebhook(await signStripeWebhook(url, event, signingSecret), webhook);
}

it("uses the balance CHECK to roll back competing reservations", async () => {
  const account = await seed("race", 100);
  const gate = hosted(account);
  const race = await Promise.allSettled([gate.reserve(request), gate.reserve(request)]);
  const rejected = race.filter((result) => result.status === "rejected");
  expect(rejected).toHaveLength(1);
  expect(rejected[0]?.reason).toBeInstanceOf(InsufficientFundsError);
  expect(await ledger.balance(account)).toBe(12);
  expect((await ledger.entries(account, {})).map(({ kind }) => kind)).toEqual(["topup", "reserve"]);
  const zero = await seed("empty");
  await expect(hosted(zero).reserve(request)).rejects.toThrow(InsufficientFundsError);
  expect(await ledger.balance(zero)).toBe(0);
  expect(await ledger.entries(zero, {})).toEqual([]);
});

it("requires a positive balance for free usage and returns the whole hold", async () => {
  const freeRequest = { ...request, maxCost: microUsd(0) };
  const empty = await seed("free-model-empty");
  await expect(hosted(empty).reserve(freeRequest)).rejects.toThrow(InsufficientFundsError);
  expect(await ledger.entries(empty, {})).toEqual([]);

  const account = await seed("free-model-funded", 1);
  const gate = hosted(account);
  const { id } = await gate.reserve(freeRequest);
  expect(await ledger.balance(account)).toBe(0);
  await gate.settle(id, freeRequest.maxCost);

  const rows = await ledger.entries(account, { reservationId: id });
  expect(rows.map(({ kind, amount }) => [kind, amount]).sort()).toEqual([
    ["reserve", 1],
    ["settle", 0],
  ]);
  expect(await ledger.balance(account)).toBe(1);
});

it("returns unused amounts exactly once and keeps another org isolated", async () => {
  const a = await seed("tenant-a", 100);
  const b = await seed("tenant-b", 333);
  const before = await ledger.entries(b, {});
  const source = hosted(a);
  const other = hosted(b);

  const reserve = await source.reserve(request);
  await expect(other.settle(reserve.id, microUsd(30))).rejects.toThrow(ReservationError);
  await Promise.all([
    source.settle(reserve.id, microUsd(30)),
    source.settle(reserve.id, microUsd(30)),
  ]);
  expect(await ledger.balance(a)).toBe(67);
  expect(await ledger.balance(b)).toBe(333);
  expect(await ledger.entries(b, {})).toEqual(before);

  const hold = await source.reserve({ ...request, maxCost: microUsd(60) });
  expect(await ledger.balance(a)).toBe(1);
  await source.release(hold.id);
  await source.release(hold.id);
  expect(await ledger.balance(a)).toBe(67);
  expect(
    await ledger.entries(a, { reservationId: hold.id, from: 0, until: Date.now() + 1 }),
  ).toHaveLength(2);
});

it("enforces append-only storage and rejects invalid writes", async () => {
  const org = await seed("protected", 100);
  const gate = hosted(org);
  const { id } = await gate.reserve(request);
  const rows = await ledger.entries(org, { reservationId: id });
  const reserve = rows[0];
  if (reserve?.kind !== "reserve") throw new Error("Missing reserve");

  const terminal = {
    ...reserve,
    kind: "settle",
    amount: microUsd(100),
    idempotencyKey: "manual",
  } as const;
  await expect(ledger.append(org, terminal)).rejects.toThrow(ReservationError);
  await expect(ledger.append(org, { ...terminal, kind: "release" })).rejects.toThrow(
    ValidationError,
  );
  await expect(ledger.recordStripeTopUp(org, "evt", reserve)).rejects.toThrow(ValidationError);
  await expect(
    ledger.append(org, { ...terminal, reservationId: reservationId.parse("missing") }),
  ).rejects.toThrow(ReservationError);

  await expect(
    env.DB.prepare("UPDATE ledger_entries SET amount_micro_usd=1 WHERE org_id=?").bind(org).run(),
  ).rejects.toThrow("append-only");
  await expect(
    env.DB.prepare("DELETE FROM ledger_entries WHERE org_id=?").bind(org).run(),
  ).rejects.toThrow("append-only");
  const refund: LedgerEntry = {
    kind: "refund",
    idempotencyKey: "refund",
    amount: microUsd(10),
    createdAt: 0,
  };
  await ledger.append(org, refund);
  await ledger.append(org, refund);
  expect(await ledger.balance(org)).toBe(2);
  await expect(ledger.append(orgId.parse("nonexistent"), refund)).rejects.toThrow();
});

it("credits paid checkout sessions once across duplicate event IDs and session IDs", async () => {
  const account = await seed("stripe-paid");
  const fields = {
    eventId: "evt_original",
    sessionId: "cs_once",
    orgId: account,
    amountCents: 1_234,
  };
  const first = stripeCheckoutEvent(fields);
  const second = stripeCheckoutEvent({
    ...fields,
    eventId: "evt_async",
    type: "checkout.session.async_payment_succeeded",
  });
  const mutatedReplay = stripeCheckoutEvent({ ...fields, sessionId: "cs_replayed" });
  const responses = await Promise.all([deliver(first), deliver(first), deliver(second)]);
  expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
  expect((await deliver(mutatedReplay)).status).toBe(200);
  expect(await ledger.balance(account)).toBe(12_340_000);
  const entries = await ledger.entries(account, {});
  expect(entries).toHaveLength(1);
  expect(entries[0]?.idempotencyKey).toBe("topup:cs_once");
  expect(
    await env.DB.prepare("SELECT count(*) AS count FROM stripe_events WHERE event_id IN (?, ?)")
      .bind("evt_original", "evt_async")
      .first<number>("count"),
  ).toBe(2);
});

it("handles asynchronous success after the unpaid checkout and ignores other event types", async () => {
  const account = await seed("stripe-async");
  const fields = { eventId: "evt_pending", sessionId: "cs_async", orgId: account };
  expect((await deliver(stripeCheckoutEvent({ ...fields, paymentStatus: "unpaid" }))).status).toBe(
    200,
  );
  expect((await deliver(stripeCheckoutEvent({ ...fields, type: "customer.updated" }))).status).toBe(
    200,
  );
  expect(await ledger.balance(account)).toBe(0);

  const paid = stripeCheckoutEvent({
    ...fields,
    eventId: "evt_paid",
    type: "checkout.session.async_payment_succeeded",
  });
  expect((await deliver(paid)).status).toBe(200);
  expect(await ledger.balance(account)).toBe(10_000_000);
});

it("rejects invalid signatures and malformed signed events", async () => {
  const account = await seed("stripe-invalid");
  const event = stripeCheckoutEvent({
    eventId: "evt_invalid",
    sessionId: "cs_invalid",
    orgId: account,
  });
  expect((await deliver(event, "wrong-secret")).status).toBe(400);
  expect((await handleStripeWebhook(new Request(url), webhook)).status).toBe(400);
  expect((await deliver("not-json")).status).toBe(400);
  expect((await deliver({ ...event, id: "" })).status).toBe(400);
  expect(
    (await deliver({ ...event, data: { object: { metadata: { product: "carl" } } } })).status,
  ).toBe(400);
  expect(
    (
      await deliver(
        stripeCheckoutEvent({
          eventId: event.id,
          sessionId: "bad",
          orgId: account,
          amountCents: -1,
        }),
      )
    ).status,
  ).toBe(400);
  expect(await ledger.balance(account)).toBe(0);
});

it("pages an organization ledger by time and ID without exposing another org", async () => {
  const local = await seed("paged");
  await seed("private", 999);
  for (const [timestamp, amount] of [
    [0, 10],
    [5, 20],
    [5, 30],
    [5, 40],
  ] as const) {
    await ledger.append(local, {
      kind: "topup",
      amount: microUsd(amount),
      idempotencyKey: `paged-${String(amount)}`,
      createdAt: timestamp,
    });
  }
  const db = createDb(env.DB);
  const first = await orgLedger(db, local, { limit: 2 });
  const cursor = first.older;
  if (!cursor) throw new Error("Expected an older page");
  const second = await orgLedger(db, local, { limit: 2, before: cursor });

  expect(first.entries.map(({ createdAt }) => createdAt)).toEqual([5, 5]);
  expect(second.entries.map(({ createdAt }) => createdAt)).toEqual([5, 0]);
  expect([...first.entries, ...second.entries].map(({ amount }) => amount).sort()).toEqual([
    10, 20, 30, 40,
  ]);
  expect(second.older).toBeUndefined();
  expect(first.newer).toBeUndefined();
  // Fewer than a page of newer rows: Newer goes back to the whole first page.
  if (!second.newer) throw new Error("Expected a newer page");
  const back = await orgLedger(db, local, { limit: 2, after: second.newer });
  expect(back).toEqual(first);
});

it("filters zero-cost settlements and limits audit spend after grouping", async () => {
  const org = await seed("audit-spend");
  await env.DB.prepare(
    `INSERT INTO ledger_entries
    (id, org_id, kind, amount_micro_usd, member_id, task_id, spend_kind, idempotency_key, created_at)
    VALUES
      ('one', ?1, 'settle', 40, 'member', 'task', 'model', 'one', 10),
      ('two', ?1, 'settle', 20, 'member', 'task', 'tool', 'two', 20),
      ('free', ?1, 'settle', 0, 'member', 'free-task', 'model', 'free', 30),
      ('topup', ?1, 'topup', 100, NULL, NULL, NULL, 'topup', 5)`,
  )
    .bind(org)
    .run();

  await expect(auditSpend(env.DB, org, 0, ["one", "two", "free"], 2)).resolves.toMatchObject([
    { at: 20, actor: "member", detail: { kind: "settled", amount: 60, spendKind: null } },
    { at: 5, actor: null, detail: { kind: "topup", amount: 100 } },
  ]);
  // An export reads one row at a time and resumes after the last one.
  const page = (before?: { at: number; id: string }) =>
    auditSpend(env.DB, org, 0, ["one", "two", "free"], 1, { until: 21, before });
  const [task] = await page();
  const [topup] = await page(task);
  expect([task?.at, topup?.at]).toEqual([20, 5]);
  await expect(page(topup)).resolves.toEqual([]);
});

it("pages forward through the ledger with an after cursor", async () => {
  const local = await seed("paged-forward");
  for (const timestamp of [1, 2, 3, 4, 5]) {
    await ledger.append(local, {
      kind: "topup",
      amount: microUsd(timestamp),
      idempotencyKey: `forward-${String(timestamp)}`,
      createdAt: timestamp,
    });
  }
  const db = createDb(env.DB);
  const times = (page: { entries: readonly { createdAt: number }[] }) =>
    page.entries.map(({ createdAt }) => createdAt);
  const first = await orgLedger(db, local, { limit: 2 });
  if (!first.older) throw new Error("Expected an older page");
  const second = await orgLedger(db, local, { limit: 2, before: first.older });
  if (!second.older) throw new Error("Expected a last page");
  const last = await orgLedger(db, local, { limit: 2, before: second.older });
  expect([times(first), times(second), times(last)]).toEqual([[5, 4], [3, 2], [1]]);
  if (!last.newer) throw new Error("Expected a newer page");
  const middle = await orgLedger(db, local, { limit: 2, after: last.newer });
  expect(times(middle)).toEqual([3, 2]);
  expect(middle.older).toEqual(second.older);
  expect(middle.newer).toEqual(second.newer);
});

it("measures spend since the latest top-up for one organization only", async () => {
  const account = await seed("alerts");
  expect(await orgSpendSinceTopUp(env.DB, account)).toBeUndefined();
  const other = await seed("alerts-other", 500);
  const topUp = (key: string, amount: number, createdAt: number) =>
    ledger.append(account, {
      kind: "topup",
      amount: microUsd(amount),
      idempotencyKey: key,
      createdAt,
    });
  await topUp("first", 100, 1);
  const gate = hosted(account);
  const settled = await gate.reserve({ ...request, maxCost: microUsd(20) });
  await gate.settle(settled.id, microUsd(10));
  await gate.reserve({ ...request, maxCost: microUsd(30) });
  await hosted(other).reserve(request);
  expect(await orgSpendSinceTopUp(env.DB, account)).toEqual({
    topUpKey: "first",
    available: 56,
    settled: 11,
    open: 33,
    base: 100,
  });

  await topUp("second", 1_000, Date.now() + 60_000);
  expect(await orgSpendSinceTopUp(env.DB, account)).toEqual({
    topUpKey: "second",
    available: 1_056,
    settled: 0,
    open: 33,
    base: 1_089,
  });
});

const cycleEntry = (kind: "topup" | "grant", amount: number, key: string): LedgerEntry => ({
  kind,
  amount: microUsd(amount),
  idempotencyKey: key,
  createdAt: 1,
});
const reserveEntry = (id: string, amount: number) => ({
  kind: "reserve" as const,
  reservationId: reservationId.parse(id),
  memberId: request.memberId,
  taskId: request.taskId,
  spendKind: "model" as const,
  priceTableVersion: "test",
  amount: microUsd(amount),
  idempotencyKey: `reserve:${id}`,
  createdAt: 2,
});
const closeEntry = (kind: "settle" | "release", id: string, amount: number): LedgerEntry => ({
  ...reserveEntry(id, amount),
  kind,
  idempotencyKey: `terminal:${id}`,
});
const buckets = async (account: OrgId) => {
  const { included, purchased, total } = await ledger.balances(account);
  return [included, purchased, total];
};

it("spends included credits first and returns unused credits to the bucket they came from", async () => {
  const account = await seed("buckets-order", 50);
  await ledger.append(account, cycleEntry("grant", 30, "grant:1"));
  expect(await buckets(account)).toEqual([30, 50, 80]);
  expect(await ledger.balance(account)).toBe(80);

  await ledger.append(account, reserveEntry("a", 40));
  expect(await buckets(account)).toEqual([0, 40, 40]);
  await ledger.append(account, closeEntry("settle", "a", 25));
  // 25 charged from the included credits; 5 included and 10 purchased go back.
  expect(await buckets(account)).toEqual([5, 50, 55]);

  await ledger.append(account, reserveEntry("b", 55));
  expect(await buckets(account)).toEqual([0, 0, 0]);
  await ledger.append(account, closeEntry("release", "b", 0));
  expect(await buckets(account)).toEqual([5, 50, 55]);
  await expect(ledger.append(account, reserveEntry("c", 56))).rejects.toThrow(
    InsufficientFundsError,
  );
  expect(await buckets(account)).toEqual([5, 50, 55]);
});

it("takes refunds from purchased credits only and rejects expire through append", async () => {
  const account = await seed("buckets-refund", 10);
  await ledger.append(account, cycleEntry("grant", 5, "grant:1"));
  const refund = (amount: number, key: string): LedgerEntry => ({
    kind: "refund",
    amount: microUsd(amount),
    idempotencyKey: key,
    createdAt: 3,
  });
  await expect(ledger.append(account, refund(11, "r1"))).rejects.toThrow(InsufficientFundsError);
  await ledger.append(account, refund(10, "r2"));
  expect(await buckets(account)).toEqual([5, 0, 5]);
  await expect(ledger.append(account, { ...refund(5, "e1"), kind: "expire" })).rejects.toThrow(
    ValidationError,
  );
});

it("renews included credits once per invoice: wipes what is left, then grants", async () => {
  const account = await seed("buckets-renew", 20);
  const renewal = { eventId: "evt_i1", invoiceId: "in_1", amount: microUsd(39), createdAt: 5 };
  await ledger.renewIncluded(account, renewal);
  expect(await buckets(account)).toEqual([39, 20, 59]);
  await ledger.append(account, reserveEntry("r", 10));
  await ledger.append(account, closeEntry("settle", "r", 4));
  expect(await buckets(account)).toEqual([35, 20, 55]);

  // The same event, or the same invoice under another event, changes nothing.
  await ledger.renewIncluded(account, renewal);
  await ledger.renewIncluded(account, { ...renewal, eventId: "evt_i1_again" });
  expect(await buckets(account)).toEqual([35, 20, 55]);

  await ledger.renewIncluded(account, {
    ...renewal,
    eventId: "evt_i2",
    invoiceId: "in_2",
    createdAt: 6,
  });
  expect(await buckets(account)).toEqual([39, 20, 59]);
  const rows = await ledger.entries(account, {});
  expect(rows.filter(({ kind }) => kind === "expire").map(({ amount }) => amount)).toEqual([0, 35]);
  expect(rows.filter(({ kind }) => kind === "grant").map(({ amount }) => amount)).toEqual([39, 39]);
});

it("forfeits the unused included credits of a hold that outlives its cycle", async () => {
  const account = await seed("buckets-forfeit", 10);
  await ledger.append(account, cycleEntry("grant", 30, "grant:1"));
  await ledger.append(account, reserveEntry("slow", 35));
  expect(await buckets(account)).toEqual([0, 5, 5]);
  await ledger.renewIncluded(account, {
    eventId: "evt_f",
    invoiceId: "in_f",
    amount: microUsd(39),
    createdAt: 6,
  });
  expect(await buckets(account)).toEqual([39, 5, 44]);
  // 10 is charged (included first). The 20 unused included credits expired; purchased returns.
  await ledger.append(account, closeEntry("settle", "slow", 10));
  expect(await buckets(account)).toEqual([39, 10, 49]);
});

it("keeps both bucket CHECK constraints in the database", async () => {
  const account = await seed("buckets-check", 10);
  await expect(
    env.DB.prepare("UPDATE balances SET included_micro_usd = -1 WHERE org_id = ?")
      .bind(account)
      .run(),
  ).rejects.toThrow(/balances_included_non_negative/);
  await expect(
    env.DB.prepare("UPDATE balances SET purchased_micro_usd = -1 WHERE org_id = ?")
      .bind(account)
      .run(),
  ).rejects.toThrow(/balances_non_negative/);
});

it("reads empty buckets for an org with no balance row", async () => {
  const account = await seed("buckets-empty");
  expect(await buckets(account)).toEqual([0, 0, 0]);
});

const usageRow = (
  account: OrgId,
  suffix: string,
  kind: "reserve" | "settle",
  spendKind: "model" | "sandbox" | "tool",
  amount: number,
  taskName: string,
  at: number,
  who = "member",
): LedgerEntry => ({
  kind,
  reservationId: reservationId.parse(`res-${account}-${suffix}`),
  memberId: memberId.parse(who),
  taskId: taskId.parse(taskName),
  spendKind,
  priceTableVersion: "test",
  amount: microUsd(amount),
  idempotencyKey: `${kind}:${account}:${suffix}`,
  createdAt: at,
});

it("shows one receipt per task beside top-ups, never repeating a task across pages", async () => {
  const account = await seed("activity", 1_000_000);
  const rows = [
    usageRow(account, "a", "reserve", "model", 130_000, "task-a", 1_000),
    usageRow(account, "a", "settle", "model", 120_000, "task-a", 1_001),
    usageRow(account, "b", "reserve", "sandbox", 70_000, "task-a", 1_002),
    usageRow(account, "b", "settle", "sandbox", 60_000, "task-a", 1_003),
    usageRow(account, "c", "reserve", "model", 50_000, "task-open", 2_000),
  ];
  for (const row of rows) await ledger.append(account, row);
  for (const kind of ["grant", "refund"] as const) {
    await ledger.append(account, {
      kind,
      amount: microUsd(100),
      idempotencyKey: `${kind}-activity`,
      createdAt: 500,
    });
  }
  const db = createDb(env.DB);
  const first = await orgActivity(db, account, { limit: 3, feeBps: 2000 });
  expect(first.items.map(({ type }) => type)).toEqual(["task"]);
  const cursor = first.older;
  if (!cursor) throw new Error("Expected an older page");
  const second = await orgActivity(db, account, { limit: 10, before: cursor, feeBps: 2000 });
  expect(second.items.map(({ type }) => type)).toEqual(expect.arrayContaining(["grant", "refund"]));
  expect(second.items.map(({ type }) => type)).not.toContain("task");
  const [task] = first.items;
  expect(task).toMatchObject({
    type: "task",
    receipt: { model: 100_000, sandbox: 50_000, fee: 30_000, total: 180_000 },
  });
  expect(first.items.concat(second.items).filter(({ type }) => type === "task")).toHaveLength(1);

  // Paging back up: a page cut through the task's rows leaves it to the page with its newest row.
  const bottom = await orgActivity(db, account, { limit: 2, before: cursor, feeBps: 2000 });
  expect(bottom.items).toEqual([]);
  if (!bottom.newer) throw new Error("Expected a newer page");
  // Just above: only the task's second-newest row, so the task stays on the page above.
  const up = await orgActivity(db, account, { limit: 1, after: bottom.newer, feeBps: 2000 });
  expect(up.items).toEqual([]);
  expect(up.newer).toBeDefined();
});

it("counts coding server jobs since a time and reads one task's rows or a member's latest tasks", async () => {
  const account = await seed("receipts", 1_000_000);
  const other = await seed("receipts-other", 1_000_000);
  const rows = [
    usageRow(account, "a", "reserve", "model", 120, "task-a", 1_000),
    usageRow(account, "a", "settle", "model", 100, "task-a", 1_001),
    usageRow(account, "b", "reserve", "sandbox", 60, "task-a", 1_002),
    usageRow(account, "b", "settle", "sandbox", 60, "task-a", 1_003),
    usageRow(account, "c", "reserve", "model", 50, "task-b", 2_000),
    usageRow(account, "c", "settle", "model", 40, "task-b", 2_001),
    usageRow(account, "d", "reserve", "model", 50, "task-c", 3_000, "someone"),
    usageRow(account, "d", "settle", "model", 40, "task-c", 3_001, "someone"),
    // Channel learning is spend no member asked for.
    usageRow(account, "e", "reserve", "model", 50, "knowledge:learn", 4_000),
    usageRow(account, "e", "settle", "model", 40, "knowledge:learn", 4_001),
    // Reserved but not settled yet.
    usageRow(account, "f", "reserve", "model", 50, "task-open", 5_000),
  ];
  for (const row of rows) await ledger.append(account, row);
  await ledger.append(other, usageRow(other, "x", "reserve", "sandbox", 60, "task-a", 1_500));

  expect(await ledger.spendCountSince(account, "sandbox", 0)).toBe(1);
  expect(await ledger.spendCountSince(account, "sandbox", 1_003)).toBe(0);
  expect(await ledger.spendCountSince(other, "sandbox", 0)).toBe(1);
  expect(await ledger.spendCountSince(orgId.parse("nobody"), "sandbox", 0)).toBe(0);

  const reservations = rows.flatMap((row) => ("reservationId" in row ? [row.reservationId] : []));
  const task = await ledger.taskEntries(account, taskId.parse("task-a"), reservations);
  expect(task.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
    `reserve:${account}:a`,
    `settle:${account}:a`,
    `reserve:${account}:b`,
    `settle:${account}:b`,
  ]);

  const recent = await ledger.recentTaskEntries(
    account,
    memberId.parse("member"),
    10,
    () => reservations,
  );
  const tasks = [...new Set(recent.map((row) => ("taskId" in row ? row.taskId : "")))];
  expect(tasks.toSorted()).toEqual(["task-a", "task-b"]);
  const latest = await ledger.recentTaskEntries(
    account,
    memberId.parse("member"),
    1,
    () => reservations,
  );
  expect(new Set(latest.map((row) => ("taskId" in row ? row.taskId : "")))).toEqual(
    new Set(["task-b"]),
  );
  expect(
    await ledger.recentTaskEntries(account, memberId.parse("nobody"), 5, () => reservations),
  ).toEqual([]);
  expect(await ledger.taskEntries(account, taskId.parse("task-a"), [])).toEqual([]);
  expect(await ledger.recentTaskEntries(account, request.memberId, 5, () => [])).toEqual([]);
});

it("checks bounded batches of receipt candidates and keeps all rows of selected tasks", async () => {
  const account = await seed("workspace-receipts", 1_000_000);
  const local = [
    usageRow(account, "old", "reserve", "model", 50, "task-old", 1),
    usageRow(account, "old", "settle", "model", 40, "task-old", 2),
    usageRow(account, "new", "reserve", "model", 50, "task-new", 3),
    usageRow(account, "new", "settle", "model", 40, "task-new", 4),
    usageRow(account, "open", "reserve", "tool", 50, "task-new", 5),
  ];
  for (const row of local) await ledger.append(account, row);
  // Put the foreign settlement that shares the older local task's ID on the first page.
  const foreignAt = 6;
  for (let index = 0; index < 51; index++) {
    const task = index === 0 ? "task-old" : `task-foreign-${String(index)}`;
    const suffix = `foreign-${String(index)}`;
    const settledAt = index === 0 ? foreignAt + 1 : foreignAt;
    await ledger.append(account, usageRow(account, suffix, "reserve", "model", 50, task, 5));
    await ledger.append(account, usageRow(account, suffix, "settle", "model", 40, task, settledAt));
  }

  const lookedUp: (readonly SpendRequest["taskId"][])[] = [];
  const rows = await ledger.recentTaskEntries(account, request.memberId, 1, (tasks) => {
    lookedUp.push(tasks);
    return local.flatMap((row) =>
      "taskId" in row && row.kind === "reserve" && tasks.includes(row.taskId)
        ? [row.reservationId]
        : [],
    );
  });
  expect(lookedUp.map((tasks) => tasks.length)).toEqual([50, 3, 1]);
  expect(lookedUp.at(-1)).toEqual(["task-new"]);
  expect(rows.map((row) => row.idempotencyKey)).toEqual(
    local.slice(2).map((row) => row.idempotencyKey),
  );
});

it("holds and settles at zero on the workspace's own key, with no balance", async () => {
  const account = await seed("own-key-zero");
  const gate = new HostedBillingGate({
    orgId: account,
    ledger,
    feeBps: 2_000,
    logger: { error: () => undefined },
    ownKey: { sandboxDailyCap: 1, toolDailyCap: 1, serverTimeFree: true },
  });
  const model = await gate.reserve({ ...request, maxCost: microUsd(5_000) });
  await gate.settle(model.id, microUsd(4_000));
  const sandbox = await gate.reserve({ ...request, kind: "sandbox", maxCost: microUsd(900) });
  await gate.release(sandbox.id);
  expect(await ledger.balance(account)).toBe(0);
  // One job was reserved today, and the cap is one.
  await expect(gate.reserve({ ...request, kind: "sandbox" })).rejects.toThrow("Daily limit");
  expect(await ledger.taskEntries(account, request.taskId, [model.id, sandbox.id])).toHaveLength(4);
});

it("keeps the tokens of each own-key model call for the task's receipt", async () => {
  const account = await seed("own-key-tokens");
  const gate = new HostedBillingGate({
    orgId: account,
    ledger,
    feeBps: 2_000,
    logger: { error: () => undefined },
    ownKey: { sandboxDailyCap: 1, toolDailyCap: 1, serverTimeFree: true },
  });
  const call = { ...request, taskId: taskId.parse("task-tokens"), maxCost: microUsd(5_000) };
  const first = await gate.reserve(call);
  await gate.settle(first.id, microUsd(4_000), { input: 1_200, output: 340 });
  const second = await gate.reserve(call);
  await gate.settle(second.id, microUsd(1_000), { input: 800, output: 60 });
  // A call whose provider reported no usage keeps no tokens.
  const third = await gate.reserve(call);
  await gate.settle(third.id, microUsd(1_000));

  const rows = await ledger.taskEntries(account, call.taskId, [first.id, second.id, third.id]);
  const tokens = (kind: string) =>
    rows.filter((row) => row.kind === kind).map((row) => ("tokens" in row ? row.tokens : "none"));
  expect(tokens("reserve")).toEqual(["none", "none", "none"]);
  expect(tokens("settle")).toEqual(
    expect.arrayContaining([{ input: 1_200, output: 340 }, { input: 800, output: 60 }, "none"]),
  );
  const { items } = await orgActivity(createDb(env.DB), account, { limit: 10, feeBps: 2_000 });
  expect(items).toMatchObject([
    { type: "task", receipt: { ownKey: true, total: 0, tokens: { input: 2_000, output: 400 } } },
  ]);
});

it("lets only the capped number of parallel coding jobs through on the workspace's own key", async () => {
  const account = await seed("own-key-parallel");
  const gate = new HostedBillingGate({
    orgId: account,
    ledger,
    feeBps: 2_000,
    logger: { error: () => undefined },
    ownKey: { sandboxDailyCap: 2, toolDailyCap: 2, serverTimeFree: true },
  });
  const starts = await Promise.allSettled(
    Array.from({ length: 6 }, () => gate.reserve({ ...request, kind: "sandbox" })),
  );
  expect(starts.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
  expect(starts.filter(({ status }) => status === "rejected")).toHaveLength(4);
});

it("totals only settled Carl charges for thirty UTC dates within the organization", async () => {
  const account = await seed("daily-spend");
  const other = await seed("daily-spend-other");
  const start = Date.UTC(2026, 10, 15);
  const now = Date.UTC(2026, 11, 14, 19, 30);
  const end = Date.UTC(2026, 11, 15);
  const rows = [
    [account, "settle", 50, start - 1],
    [account, "settle", 100, start],
    [account, "settle", 200, start + 1],
    [account, "reserve", 5_000, start],
    [account, "topup", 10_000, now],
    [account, "settle", 0, Date.UTC(2026, 10, 16)],
    [account, "settle", 400, end - 1],
    [account, "settle", 800, end],
    [other, "settle", 1_600, start],
  ];
  await env.DB.batch(
    rows.map(([org, kind, amount, at], id) =>
      env.DB.prepare(
        "INSERT INTO ledger_entries (id, org_id, kind, amount_micro_usd, idempotency_key, created_at) VALUES (?1, ?2, ?3, ?4, ?1, ?5)",
      ).bind(`daily-${String(id)}`, org, kind, amount, at),
    ),
  );
  const daily = await dailyOrgSpend(createDb(env.DB), account, now);
  expect(daily).toHaveLength(30);
  expect(daily.at(0)).toEqual({ date: "2026-11-15", amount: 300 });
  expect(daily.at(1)).toEqual({ date: "2026-11-16", amount: 0 });
  expect(daily.at(-1)).toEqual({ date: "2026-12-14", amount: 400 });
  expect(daily.filter(({ amount }) => amount > 0)).toHaveLength(2);
});

it("exports one row per task and credit for a period within the organization", async () => {
  const account = await seed("export", 1_000_000);
  const other = await seed("export-other", 1_000_000);
  const from = Date.UTC(2026, 10, 1);
  const to = Date.UTC(2026, 11, 1);
  const credit = (kind: "topup" | "grant" | "refund", amount: number, at: number): LedgerEntry => ({
    kind,
    amount: microUsd(amount),
    idempotencyKey: `${kind}-export-${String(at)}`,
    createdAt: at,
  });
  const rows = [
    usageRow(account, "a", "reserve", "model", 130_000, "task-a", from - 2),
    usageRow(account, "a", "settle", "model", 120_000, "task-a", from - 1),
    usageRow(account, "b", "reserve", "sandbox", 70_000, "task-a", from - 1),
    credit("topup", 500_000, from),
    usageRow(account, "b", "settle", "sandbox", 60_000, "task-a", from + 1),
    usageRow(account, "c", "reserve", "model", 50_000, "task-b", from + 2),
    usageRow(account, "c", "settle", "model", 12_000, "task-b", from + 3),
    usageRow(account, "d", "reserve", "tool", 50_000, "task-b", from + 4),
    usageRow(account, "d", "settle", "tool", 24_000, "task-b", from + 5, "someone"),
    usageRow(account, "e", "reserve", "model", 50_000, "task-open", from + 6),
    credit("refund", 100, to - 1),
    credit("grant", 700, to),
  ];
  for (const row of rows) await ledger.append(account, row);
  await ledger.append(other, credit("topup", 9_000, from));

  const db = createDb(env.DB);
  // Task a's model charge settled the month before, so only its server time is in this one.
  expect(await usageExport(db, account, { from, to, feeBps: 2_000 })).toEqual([
    { type: "topup", at: from, total: 500_000 },
    { type: "task", at: from + 1, total: 60_000, model: 0, sandbox: 50_000, tools: 0, fee: 10_000 },
    {
      type: "task",
      at: from + 5,
      total: 36_000,
      model: 10_000,
      sandbox: 0,
      tools: 20_000,
      fee: 6_000,
    },
    { type: "refund", at: to - 1, total: 100 },
  ]);
  expect(await usageExport(db, account, { from: to + 1, to: to + 2, feeBps: 2_000 })).toEqual([]);
});
