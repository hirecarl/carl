import { memberId, orgId, planBlocksWipe, uninstallWaitMs, wipeWaitMs } from "@carl/core";
import type {
  Logger,
  MemberId,
  OrgId,
  WipeBilling,
  WipeCancelResult,
  WipePreview,
  WipeRequestResult,
} from "@carl/core";
import { z } from "zod";
import { eraseStorage } from "./storage-erase.js";
import { errorCode } from "./wiring/config.js";

const requestKey = "wipe:request";
/** All that stays after a wipe: when it finished, so nothing older can write again. */
const doneKey = "wipe:done-at";
const threadsPerTick = 200;

const request = z.object({
  /** Missing when only an uninstall asked for it. */
  requestedBy: memberId.optional(),
  /** Carl was uninstalled, so the wipe goes ahead unless the same organization installs him again. */
  uninstalled: z.literal(true).optional(),
  orgId: orgId.optional(),
  requestedAt: z.int(),
  dueAt: z.int(),
  startedAt: z.int().optional(),
});
type WipeState = z.infer<typeof request>;

const counted = {
  connections: ["mcp_connections", ""],
  schedules: ["schedules", "WHERE status <> 'deleted'"],
  skills: ["skills", ""],
  facts: ["channel_memories", ""],
  events: ["audit_events", ""],
  threads: ["wipe_threads", ""],
} as const;

interface WipeDependencies {
  readonly storage: DurableObjectStorage;
  readonly logger: Logger;
  readonly isAdmin: (member: MemberId) => Promise<boolean>;
  /** Tells the workspace's admins. Never throws. */
  readonly notifyAdmins: (text: string) => Promise<void>;
  /** The name an admin types to confirm. */
  readonly name: () => Promise<string>;
  readonly currentOrg: () => Promise<OrgId | undefined>;
  /** Hosted only: the organization's money, its installation and its D1 rows. */
  readonly hosted?:
    | {
        readonly billing: (org: OrgId) => Promise<WipeBilling>;
        /** The organization Carl is installed for now, or undefined after an uninstall. */
        readonly installedOrg: () => Promise<OrgId | undefined>;
        /** Revokes the bot token and deletes the D1 rows. Safe to run again. */
        readonly remove: (org: OrgId, startedAt: number) => Promise<void>;
      }
    | undefined;
  readonly audit: (
    org: OrgId | undefined,
    member: MemberId,
    action: "requested" | "cancelled",
  ) => void;
  /** Keeps `tick` running until the request is gone. */
  readonly arm: () => Promise<void>;
  readonly disarm: () => Promise<void>;
  /** Threads Carl worked in before it kept a list of them. */
  readonly earlierThreads: () => string[];
  /** Stops one thread's work and deletes what it holds. */
  readonly wipeThread: (name: string) => Promise<void>;
  /** Closes reservations that running work left open, so no credits stay held. */
  readonly closeReservations: () => Promise<void>;
  /** Starts the empty workspace again: its tables' triggers and its own timers. */
  readonly restart: () => Promise<void>;
}

/** Deletes everything Carl stores about a workspace, once, and survives a crash (ADR 0060). */
export class WorkspaceWipe {
  private running?: Promise<void> | undefined;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly now: () => number = Date.now,
  ) {
    storage.sql.exec("CREATE TABLE IF NOT EXISTS wipe_threads (name TEXT PRIMARY KEY NOT NULL)");
  }

  state(): WipeState | undefined {
    return request.optional().parse(this.storage.kv.get(requestKey));
  }

  /** When the last wipe finished. */
  doneAt() {
    return z.int().optional().parse(this.storage.kv.get(doneKey));
  }

  /** Whether work that happened at `at` must be dropped: a wipe is running, or has passed it. */
  blocks(at?: number) {
    if (this.state()?.startedAt !== undefined) return true;
    const done = this.doneAt();
    return at !== undefined && done !== undefined && at <= done;
  }

  /**
   * Lists a thread before it stores anything, so a wipe can reach it. `stale` means the thread is
   * not on the list of a wiped workspace: it may still hold data from before, which it must erase.
   */
  enter(name: string, at?: number) {
    if (this.blocks(at)) return { admitted: false, stale: false };
    const added = this.storage.sql
      .exec(
        "INSERT INTO wipe_threads (name) VALUES (?) ON CONFLICT DO NOTHING RETURNING name",
        name,
      )
      .toArray().length;
    return { admitted: true, stale: added > 0 && this.doneAt() !== undefined };
  }

  async preview(member: MemberId, deps: WipeDependencies): Promise<WipePreview | undefined> {
    if (!(await deps.isAdmin(member))) return;
    const org = await deps.currentOrg();
    const pending = this.state();
    return {
      name: await deps.name(),
      hosted: deps.hosted !== undefined,
      counts: {
        connections: this.count("connections"),
        schedules: this.count("schedules"),
        skills: this.count("skills"),
        facts: this.count("facts"),
        events: this.count("events"),
        threads: this.count("threads"),
      },
      billing: org && (await deps.hosted?.billing(org)),
      pending: pending?.requestedBy && {
        requestedBy: pending.requestedBy,
        dueAt: pending.dueAt,
        started: pending.startedAt !== undefined,
      },
    };
  }

  async request(
    member: MemberId,
    typed: string,
    deps: WipeDependencies,
  ): Promise<WipeRequestResult> {
    if (!(await deps.isAdmin(member))) return "forbidden";
    const name = await deps.name();
    if (typed.trim() !== name) return "wrong_name";
    const org = await deps.currentOrg();
    if (org && planBlocksWipe(await deps.hosted?.billing(org))) return "plan_renews";
    // Checked after the calls above, so two admins can't both start one.
    // An admin can only ask while Carl is installed, so a wait left by an uninstall is over.
    const earlier = this.state();
    if (earlier && (earlier.requestedBy || earlier.startedAt !== undefined))
      return "already_requested";
    const requestedAt = this.now();
    const dueAt = requestedAt + wipeWaitMs;
    this.storage.kv.put(requestKey, { requestedBy: member, orgId: org, requestedAt, dueAt });
    deps.audit(org, member, "requested");
    await deps.arm();
    await deps.notifyAdmins(
      `<@${member}> asked Carl to delete all data of this workspace. Nothing is deleted before ${utc(dueAt)}, and after that it can't be undone. Any admin can stop it: send Carl \`keep workspace data\`.`,
    );
    return "requested";
  }

  /** Carl was uninstalled: deletes everything unless the same organization comes back in time. */
  async uninstalled(org: OrgId, deps: WipeDependencies) {
    const pending = this.state();
    if (pending?.startedAt !== undefined) return;
    const requestedAt = this.now();
    this.storage.kv.put(requestKey, {
      ...(pending ?? { orgId: org, requestedAt, dueAt: requestedAt + uninstallWaitMs }),
      uninstalled: true,
    });
    await deps.arm();
  }

  async cancel(member: MemberId, deps: WipeDependencies): Promise<WipeCancelResult> {
    if (!(await deps.isAdmin(member))) return "forbidden";
    const pending = this.state();
    if (!pending) return "nothing_to_cancel";
    if (pending.startedAt !== undefined) return "already_started";
    this.storage.kv.delete(requestKey);
    deps.audit(pending.orgId, member, "cancelled");
    await deps.disarm();
    await deps.notifyAdmins(
      `<@${member}> cancelled the deletion. Carl keeps this workspace's data.`,
    );
    return "cancelled";
  }

  /** Runs on a timer. Every step can be repeated, so a crash only delays the wipe. */
  tick(deps: WipeDependencies) {
    this.running ??= this.advance(deps)
      .catch((error: unknown) => {
        deps.logger.error("wipe.step_failed", { code: errorCode(error) });
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async advance(deps: WipeDependencies) {
    const pending = this.state();
    if (!pending) {
      await deps.disarm();
      return;
    }
    const startedAt = pending.startedAt ?? (await this.start(pending, deps));
    if (startedAt === undefined) return;

    const threads = z
      .array(z.object({ name: z.string() }))
      .parse(
        this.storage.sql.exec("SELECT name FROM wipe_threads LIMIT ?", threadsPerTick).toArray(),
      );
    for (const { name } of threads) {
      await deps.wipeThread(name);
      this.storage.sql.exec("DELETE FROM wipe_threads WHERE name = ?", name);
    }
    // The rest follow on the next tick.
    if (threads.length === threadsPerTick) return;
    await deps.closeReservations();
    if (pending.orgId) await deps.hosted?.remove(pending.orgId, startedAt);
    this.storage.transactionSync(() => {
      eraseStorage(this.storage);
      this.storage.kv.put(doneKey, this.now());
    });
    await this.storage.deleteAlarm();
    await deps.restart();
    deps.logger.info("wipe.finished", {});
  }

  /** The point of no return, or undefined while the wipe waits or when it can't go ahead. */
  private async start(pending: WipeState, deps: WipeDependencies) {
    const { orgId: org } = pending;
    if (org && deps.hosted && pending.uninstalled) {
      const installed = await deps.hosted.installedOrg();
      if (this.state()?.requestedAt !== pending.requestedAt) return;
      if (installed === org) {
        // Carl is back. Only an admin's own request still stands.
        if (pending.requestedBy)
          this.storage.kv.put(requestKey, { ...pending, uninstalled: undefined });
        else {
          this.storage.kv.delete(requestKey);
          await deps.disarm();
        }
        return;
      }
      // Another organization must never start with this one's data, so that can't wait.
      if (installed === undefined && this.now() < pending.dueAt) return;
      return this.begin(pending, deps);
    }
    if (this.now() < pending.dueAt) return;
    let refusal: string | undefined;
    if (org && deps.hosted) {
      const installed = await deps.hosted.installedOrg();
      if (installed !== undefined && installed !== org)
        refusal = "Carl is now installed for another organization.";
      else if (planBlocksWipe(await deps.hosted.billing(org)))
        refusal = "The plan renews again. Cancel it on the Billing page, then ask again.";
    }
    // A cancel may have arrived while those were read.
    if (this.state()?.requestedAt !== pending.requestedAt) return;
    if (refusal) {
      this.storage.kv.delete(requestKey);
      await deps.disarm();
      await deps.notifyAdmins(`Carl did not delete this workspace's data. ${refusal}`);
      return;
    }
    const startedAt = this.begin(pending, deps);
    // Sent now, because a hosted wipe ends by revoking the token that could send it.
    await deps.notifyAdmins("Carl is now deleting all data of this workspace.");
    return startedAt;
  }

  private begin(pending: WipeState, deps: WipeDependencies) {
    const startedAt = this.now();
    this.storage.kv.put(requestKey, { ...pending, startedAt });
    for (const name of deps.earlierThreads())
      this.storage.sql.exec(
        "INSERT INTO wipe_threads (name) VALUES (?) ON CONFLICT DO NOTHING",
        name,
      );
    return startedAt;
  }

  private count(kind: keyof typeof counted) {
    const [name, where] = counted[kind];
    // Connection tables exist only where connections are set up.
    const exists = this.storage.sql
      .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name)
      .toArray().length;
    if (!exists) return 0;
    const row = this.storage.sql.exec(`SELECT COUNT(*) AS total FROM ${name} ${where}`).one();
    return z.int().parse(row.total);
  }
}

const utc = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
