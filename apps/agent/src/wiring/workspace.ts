import {
  D1LedgerRepository,
  HostedBillingGate,
  SelfHostBillingGate,
  WorkspaceSpend,
  orgSpendSinceTopUp,
  planGraceEnds,
} from "@carl/billing";
import type { HostedAccess, OwnKeyTerms } from "@carl/billing";
import {
  InsufficientFundsError,
  NotInstalledError,
  PlanInactiveError,
  SandboxLimitError,
  SpendLimitError,
  ToolLimitError,
  orgId,
  reservationId,
} from "@carl/core";
import type {
  BillingGate,
  Ledger,
  LedgerAccount,
  LedgerEntry,
  Logger,
  MemberId,
  MicroUsd,
  OrgId,
  Reservation,
  ReservationId,
  SpendRequest,
  TaskId,
  TaskReceipt,
  WorkspaceId,
} from "@carl/core";
import { buildReceipt, monthlyPeriod, summarizeUsage } from "@carl/metering";
import type { D1SlackInstallations } from "@carl/slack";
import type { SpendBudget } from "../spend-summary.js";
import type { WorkspaceLedger } from "../workspace-ledger.js";

export interface BillingAccount {
  readonly gate: BillingGate;
  readonly ledger: Ledger;
  readonly account: LedgerAccount;
}

/** Whether this workspace may start a task, before any of it is reserved. */
type Admission =
  /** `graceEnds` is set while a workspace without a plan runs on its existing credits. */
  | {
      readonly kind: "ok";
      readonly ownKey: boolean;
      /** Whether the plan is paid up (not in grace or retrying a failed payment). */
      readonly paid: boolean;
      readonly graceEnds?: number;
    }
  | { readonly kind: "plan_inactive" }
  | { readonly kind: "not_installed" };

export interface WorkspaceBilling {
  admit(): Promise<Admission>;
  /** Hosted only: what a task cost, from its ledger rows. */
  receipt(task: TaskId): Promise<TaskReceipt | undefined>;
  /** Hosted only: the member's latest receipts, newest first. */
  receipts(member: MemberId, limit: number): Promise<readonly TaskReceipt[]>;
  /**
   * `ownKey` is whether the task runs on the workspace's own AI key, decided when the task began
   * and carried through every charge, so flipping the switch mid-task cannot change who pays.
   */
  reserve(
    request: SpendRequest,
    expectedOrg?: OrgId,
    id?: ReservationId,
    ownKey?: boolean,
  ): Promise<Reservation>;
  accountForReservation(
    id: ReservationId,
    backgroundOrg?: OrgId,
  ): Promise<BillingAccount | undefined>;
  /** Drops what the workspace kept for a reservation once it is settled or released. */
  forget(id: ReservationId): Promise<void>;
  /** The cap or prepaid balance that spend alerts and reports measure against. */
  budget(now: number): Promise<SpendBudget | undefined>;
}

export interface WorkspaceServices {
  readonly workspaceId: WorkspaceId;
  /** Self-host: the ledger. Hosted: a per-workspace mirror of the org ledger for limits. */
  readonly workspaceLedger: WorkspaceLedger;
  readonly memberLimit: (member: MemberId) => MicroUsd | undefined;
  readonly storage: DurableObjectStorage;
  readonly logger: Logger;
}

export function selfHostBilling(
  cap: MicroUsd | undefined,
  { workspaceId, workspaceLedger: ledger, memberLimit, logger }: WorkspaceServices,
): WorkspaceBilling {
  const gate = new SelfHostBillingGate({
    workspaceId,
    ledger,
    logger,
    memberLimit,
    ...(cap === undefined ? {} : { cap }),
  });
  return {
    admit: () => Promise.resolve({ kind: "ok", ownKey: false, paid: true }),
    receipt: () => Promise.resolve(undefined),
    receipts: () => Promise.resolve([]),
    reserve: (request, _org, id) => gate.reserve(request, id),
    accountForReservation: () => Promise.resolve({ gate, ledger, account: workspaceId }),
    forget: () => Promise.resolve(),
    async budget(now) {
      if (cap === undefined) return;
      const period = monthlyPeriod(now);
      const used = summarizeUsage(await ledger.entries(workspaceId, period), period).total;
      const month = new Date(period.from).toISOString().slice(0, 7);
      return { kind: "cap", period: `month:${month}`, cap, used };
    },
  };
}

interface HostedServices {
  readonly database: D1Database;
  readonly access: HostedAccess;
  readonly installations: () => Promise<D1SlackInstallations>;
  readonly feeBps: number;
  /** When the plan launched, in epoch milliseconds. Unset means no grace window. */
  readonly planLaunchAt?: number;
}

/** Where a workspace keeps the organization each open hosted reservation belongs to. */
export const reservationKeyPrefix = "billing:reservation:";

export function hostedBilling(
  { database, access, installations, feeBps, planLaunchAt }: HostedServices,
  caps: { readonly sandboxDaily: number; readonly toolDaily: number },
  { workspaceId, workspaceLedger, memberLimit, storage, logger }: WorkspaceServices,
): WorkspaceBilling {
  const ledger = new D1LedgerRepository(database);
  // Shared by every gate for this workspace so member-limit checks stay serialized.
  const workspace = new WorkspaceSpend({ workspaceId, ledger: workspaceLedger, memberLimit });
  const forOrg = (orgId: OrgId, ownKey?: OwnKeyTerms) =>
    new HostedBillingGate({
      orgId,
      ledger,
      workspace,
      feeBps,
      logger,
      ...(ownKey && { ownKey }),
    });
  const storageKey = (id: ReservationId) => `${reservationKeyPrefix}${id}`;
  const linkedOrg = async () => (await (await installations()).find(workspaceId))?.orgId;

  // The plan decides whether a task starts; the own-key switch decides who pays for the AI.
  async function admit(org: OrgId, installedAt: number): Promise<Admission> {
    const plan = await access.plan(org);
    // Workspaces installed before the plan launched keep their credits for a while.
    const graceEnds =
      plan.state === "none" ? planGraceEnds(planLaunchAt, installedAt, Date.now()) : undefined;
    if (plan.state !== "active" && graceEnds === undefined) return { kind: "plan_inactive" };
    const ownKey = await access.ownKey(org, workspaceId);
    const paid = plan.status === "active" || plan.status === "trialing";
    return graceEnds === undefined
      ? { kind: "ok", ownKey, paid }
      : { kind: "ok", ownKey, paid, graceEnds };
  }

  return {
    async admit() {
      const linked = await (await installations()).find(workspaceId);
      return linked ? admit(linked.orgId, linked.installedAt) : { kind: "not_installed" };
    },
    async receipt(task) {
      const org = await linkedOrg();
      return (
        org &&
        buildReceipt(
          await ledger.taskEntries(org, task, workspaceLedger.reservationIds({ tasks: [task] })),
          feeBps,
        )
      );
    },
    async receipts(member, limit) {
      const org = await linkedOrg();
      if (!org) return [];
      const entries = await ledger.recentTaskEntries(org, member, limit, (tasks) =>
        workspaceLedger.reservationIds({ member, tasks }),
      );
      const byTask = new Map<TaskId, LedgerEntry[]>();
      for (const entry of entries) {
        if ("taskId" in entry)
          byTask.set(entry.taskId, [...(byTask.get(entry.taskId) ?? []), entry]);
      }
      return [...byTask.values()]
        .flatMap((rows) => buildReceipt(rows, feeBps) ?? [])
        .toSorted((left, right) => right.at - left.at);
    },
    async reserve(
      request,
      expectedOrg,
      id = reservationId.parse(crypto.randomUUID()),
      ownKey = false,
    ) {
      const linked = await (await installations()).find(workspaceId);
      if (!linked || (expectedOrg !== undefined && linked.orgId !== expectedOrg)) {
        throw new NotInstalledError();
      }
      // Every charge needs a working plan. Tasks already refused at the start meet this only
      // when the plan ends mid-task, and the work Carl does on its own (learning, schedules).
      const admission = await admit(linked.orgId, linked.installedAt);
      if (admission.kind !== "ok") throw new PlanInactiveError();
      // Who pays is the task's own-key snapshot, not the switch as it is now.
      const gate = forOrg(
        linked.orgId,
        ownKey
          ? {
              sandboxDailyCap: caps.sandboxDaily,
              toolDailyCap: caps.toolDaily,
              serverTimeFree: admission.paid,
            }
          : undefined,
      );
      // Keep in-flight charges tied to the original payer across uninstall and relink.
      const key = storageKey(id);
      await storage.put(key, linked.orgId);
      try {
        return await gate.reserve(request, id);
      } catch (error) {
        if (
          error instanceof InsufficientFundsError ||
          error instanceof SpendLimitError ||
          error instanceof SandboxLimitError ||
          error instanceof ToolLimitError
        ) {
          await storage.delete(key);
        }
        throw error;
      }
    },
    async accountForReservation(id, backgroundOrg) {
      const result = orgId.safeParse(await storage.get(storageKey(id)));
      const account = result.data ?? backgroundOrg;
      if (!account) return;
      return { gate: forOrg(account), ledger, account };
    },
    async forget(id) {
      await storage.delete(storageKey(id));
    },
    async budget() {
      const org = await linkedOrg();
      const spend = org && (await orgSpendSinceTopUp(database, org));
      if (!spend) return;
      const { topUpKey, base, settled, available } = spend;
      return { kind: "balance", period: `topup:${topUpKey}`, base, used: settled, available };
    },
  };
}
