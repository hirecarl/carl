import type { MemberId, OrgId, ReservationId, TaskId, WorkspaceId } from "./ids.js";
import type { MicroUsd } from "./money.js";
import type { ModelSpec } from "./model.js";

export type SpendKind = "model" | "sandbox" | "tool";

export interface SpendRequest {
  readonly workspaceId: WorkspaceId;
  readonly memberId: MemberId;
  readonly taskId: TaskId;
  readonly kind: SpendKind;
  readonly maxCost: MicroUsd;
  readonly modelSpec?: ModelSpec | undefined;
}

/**
 * Task IDs of background work no member asked for, such as channel learning. Their spend counts
 * toward the workspace's balance and cap, never toward a member's own limit.
 */
const backgroundTaskPrefix = "knowledge:";

export function backgroundTaskId(name: string): string {
  return `${backgroundTaskPrefix}${name}`;
}

export function isBackgroundTask(taskId: string): boolean {
  return taskId.startsWith(backgroundTaskPrefix);
}

export interface Reservation {
  readonly id: ReservationId;
  readonly request: SpendRequest;
}

/** Tokens a model call used, as its provider reported them. Kept for own-key receipts. */
export interface TokenCount {
  readonly input: number;
  readonly output: number;
}

export interface BillingGate {
  reserve(request: SpendRequest): Promise<Reservation>;
  settle(id: ReservationId, actual: MicroUsd, tokens?: TokenCount): Promise<void>;
  release(id: ReservationId): Promise<void>;
}

export interface DeferredStoppedCharge {
  readonly reservationId: ReservationId;
  readonly spec: ModelSpec;
  readonly reference: string;
  readonly fallback: MicroUsd;
}

/**
 * What one hosted task cost, built from its ledger rows. `model`, `sandbox` and `tools` are at
 * cost; `fee` is Carl's flat share on top (`feeBps` basis points of the cost) and `total` is what
 * the task took from the credits. On the workspace's own key `model` and `sandbox` are zero and
 * `ownKey` is set.
 */
export interface TaskReceipt {
  readonly taskId: TaskId;
  /** When the task's last charge settled, in epoch milliseconds. */
  readonly at: number;
  readonly ownKey: boolean;
  /** Whether the task ran a coding server, so the receipt has a server time line. */
  readonly usedSandbox: boolean;
  readonly model: MicroUsd;
  readonly models?: readonly ModelSpec[];
  readonly sandbox: MicroUsd;
  readonly tools: MicroUsd;
  readonly fee: MicroUsd;
  readonly total: MicroUsd;
  readonly feeBps: number;
  /** A charge of the task is still open (a stopped model call settles later), so the total may grow. */
  readonly pending: boolean;
  /** Model tokens of the settled calls that reported them, so an own-key bill can be matched. */
  readonly tokens?: TokenCount | undefined;
}

export type LedgerAccount = OrgId | WorkspaceId;

interface EntryFields {
  readonly idempotencyKey: string;
  readonly amount: MicroUsd;
  readonly createdAt: number;
}

export type LedgerEntry = EntryFields &
  (
    | { readonly kind: "topup" | "refund" | "grant" | "expire" }
    | {
        readonly kind: "reserve" | "settle" | "release";
        readonly reservationId: ReservationId;
        readonly memberId: MemberId;
        readonly taskId: TaskId;
        readonly spendKind: SpendKind;
        readonly priceTableVersion: string;
        readonly modelSpec?: ModelSpec;
        /** Settled model calls only: the tokens the provider reported. */
        readonly tokens?: TokenCount | undefined;
      }
  );

/**
 * An org's credits in two buckets. `included` is granted each paid billing cycle and wiped
 * when the next cycle is granted; `purchased` is bought as top-ups and never expires.
 * Reservations spend `included` first.
 */
export interface CreditBalances {
  readonly included: MicroUsd;
  readonly purchased: MicroUsd;
  readonly total: MicroUsd;
}

export interface LedgerFilter {
  readonly from?: number;
  readonly until?: number;
  readonly reservationId?: ReservationId;
}

export interface Ledger {
  append(account: LedgerAccount, entry: LedgerEntry): Promise<void>;
  entries(account: LedgerAccount, filter: LedgerFilter): Promise<readonly LedgerEntry[]>;
  balance(account: LedgerAccount): Promise<MicroUsd>;
}
