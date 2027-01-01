import {
  UpstreamError,
  encodeBase64Url,
  formatScheduleEnd,
  memberId,
  nextFire,
  compareWatch,
  fetchWatched,
  isRepeating,
  watchSnapshot,
  WatchError,
  decodeSlackMessage,
  matchesSlackKeyword,
  parseScheduleEndDate,
  scheduleWebhookBodyLimit,
} from "@carl/core";
import type {
  Logger,
  MemberId,
  MemberRoleLookup,
  MicroUsd,
  ModelSpec,
  OrgId,
  WatchValidators,
  WorkspaceId,
} from "@carl/core";
import type { SlackScheduleMessage } from "@carl/slack";
import type { Agent } from "agents";
import { z } from "zod";
import type { ScheduleJob } from "./job.js";
import { githubRunPayload } from "./github-events.js";
import { ScheduleWatches, watchDelay, watchLimit } from "./schedule-watches.js";
import { ScheduleJobs, newJobState } from "./schedule-jobs.js";
import type { JobAnswer, JobChange, JobSave, JobWaitEnd } from "./job-records.js";
import { ScheduleFollowers } from "./schedule-followers.js";
import type { FollowerServices } from "./schedule-followers.js";
import { ScheduleUnread } from "./schedule-unread.js";
import type { UnreadServices } from "./schedule-unread.js";
import { sameModel } from "./model-choices.js";
import { scheduleModelError } from "./model-policy.js";
import type { ScheduleModelPolicy } from "./model-policy.js";
import { scheduleCapNotice } from "./schedule-report.js";
import type { RecordSetting } from "./workspace-audit.js";
import {
  applyScheduleEdit,
  encodeScheduleConnections,
  encodeScheduleRule,
  isCadence,
  scheduleEditTiming,
} from "./schedule-edits.js";
import {
  scheduleHistoryRow,
  scheduleOccurrence,
  scheduleRecord,
  scheduleTrigger,
  storedScheduleDraft,
  handoverRequest,
  handoverDecision,
} from "./schedule-records.js";
import { jobState } from "./job-records.js";
import { errorCode } from "./wiring/config.js";
import type {
  DraftOwner,
  StoredDraft,
  DraftSchedule,
  ScheduleAnchor,
  ScheduleApprovalFailure,
  ScheduleChange,
  ScheduleEditDraft,
  ScheduleEndDateChange,
  ScheduleFinish,
  ScheduleGitHubCall,
  ScheduleList,
  ScheduleNotes,
  ScheduleOccurrence,
  ScheduleRecord,
  ScheduleRunsRequest,
  ScheduleTestReport,
  ScheduleTrigger,
  ScheduleWebhookCall,
  WebhookChange,
} from "./schedule-records.js";
import { shortId } from "./short-id.js";

const draftTtlMs = 30 * 60_000;
const staleRunMs = 15 * 60_000;
const recoverAfterMs = 5 * 60_000;
const recoverWithinMs = 24 * 60 * 60_000;
const keepRunsMs = 30 * 24 * 60 * 60_000;
const maxRunAttempts = 3;
/** Each schedule keeps its latest runs for `schedule runs`. */
const keepHistory = 20;
const showHistory = 10;
/** Accepted webhook runs per schedule in any rolling window of this length. */
export const webhookRunsPerWindow = 10;
const webhookWindowMs = 60 * 60_000;
const draftRow = z.object({ payload: z.string() });
const startRow = z.object({
  attempts: z.int().positive(),
  owner: memberId.nullable(),
  anchorTs: z.string().nullable(),
  trigger: scheduleTrigger,
  payload: z.string().nullable(),
});
const tableColumn = z.object({ name: z.string() });
const hashRow = z.object({ webhook_hash: z.string().nullable() });
const finishedRow = startRow.pick({ trigger: true, anchorTs: true, owner: true });
const revisionRow = z.object({ revision: z.number() });
const offerRow = z.object({
  offer_id: z.uuid(),
  sender: memberId,
  target: memberId,
  revision: z.number(),
  expires_at: z.number(),
  closed: z.number(),
});
const offerTtl = 7 * 24 * 60 * 60_000;
const countRow = z.object({ runs: z.int(), oldest: z.int().nullable() });
const skipRow = z.object({
  trigger: z.enum(["github", "slack"]),
  count: z.int().positive(),
  lastAt: z.int(),
});
const scheduleRow = z.object({
  id: z.string(),
  creator: z.string(),
  org_id: z.string().nullable(),
  channel_id: z.string(),
  thread_ts: z.string().nullable(),
  connection_id: z.string().nullable(),
  connection_ids: z.string().nullable(),
  prompt: z.string(),
  tz: z.string(),
  rule: z.string(),
  cadence: z.string().nullable(),
  model: z.string().nullable(),
  status: z.string(),
  next_fire_at: z.number().nullable(),
  end_at: z.number().nullable(),
  timer_id: z.string().nullable(),
  notes: z.string().nullable(),
  webhook_hash: z.string().nullable(),
  job: z.string().nullable(),
});

function decode(row: Record<string, string | number | boolean | null>) {
  const {
    org_id,
    channel_id,
    thread_ts,
    connection_id,
    connection_ids,
    next_fire_at,
    end_at,
    timer_id,
    rule,
    cadence,
    model,
    notes,
    webhook_hash,
    job,
    ...values
  } = scheduleRow.parse(row);
  const decodedJob = job === null ? null : jobState.parse(JSON.parse(job));
  const decodedRule: unknown = decodedJob?.rule ?? JSON.parse(cadence ?? rule);
  const decodedModel: unknown = model === null ? null : JSON.parse(model);
  const ids: unknown =
    connection_ids === null
      ? connection_id === null
        ? []
        : [connection_id]
      : JSON.parse(connection_ids);
  return scheduleRecord.parse({
    ...values,
    orgId: org_id,
    channelId: channel_id,
    threadTs: thread_ts,
    connectionIds: ids,
    nextFireAt: next_fire_at,
    endAt: end_at,
    timerId: timer_id,
    rule: decodedRule,
    model: decodedModel,
    notes: notes ?? "",
    webhook: webhook_hash !== null,
    job: decodedJob,
  });
}

function columnNames(rows: unknown) {
  return new Set(
    tableColumn
      .array()
      .parse(rows)
      .map(({ name }) => name),
  );
}

type ChangeResult =
  | "missing"
  | "forbidden"
  | "paused"
  | "github only"
  | "slack only"
  | "queued"
  | "busy"
  | "unchecked"
  | "pending"
  | "already queued"
  | "deleted"
  | "active"
  | "expired"
  | "ended"
  | "done";
type EndDateResult =
  | { kind: "missing" | "forbidden" | "cleared" }
  | { kind: "saved"; date: string }
  | { kind: "invalid"; message: string };
type StartResult =
  | { kind: "skip" }
  | {
      kind: "run";
      schedule: ScheduleRecord;
      attempt: number;
      anchorTs: string | null;
      trigger: ScheduleTrigger;
      payload: string | null;
      /** For a job's check-in. */
      job?: { budget: string; last: boolean } | undefined;
    };
interface ModelRefusal {
  kind: "model_refused";
  error: string;
}
interface ConnectionRefusal {
  kind: "connection_refused";
  error: string;
}
type ConfirmResult =
  | { kind: "missing" }
  | { kind: "elapsed" }
  | ModelRefusal
  | ConnectionRefusal
  | { kind: "edit_conflict"; reason: "missing" | "forbidden" | "stale"; id: string }
  | { kind: "edit_refused"; error: string }
  | { kind: "edited"; schedule: ScheduleRecord }
  | {
      kind: "saved";
      schedule: ScheduleRecord;
      secret: string | undefined;
      /** Why a new watch's first check failed. */
      watchProblem?: string | undefined;
    };
type CreateResult =
  | { kind: "elapsed" }
  | ModelRefusal
  | ConnectionRefusal
  | { kind: "saved"; schedule: ScheduleRecord };
type ScheduleOwner = Pick<DraftOwner, "channelId" | "memberId">;
type WebhookChangeResult =
  | {
      kind:
        | "missing"
        | "forbidden"
        | "none"
        | "webhook only"
        | "github only"
        | "slack only"
        | "watch only"
        | "deleted";
    }
  | { kind: "created"; secret: string; rotated: boolean };
export type WebhookAcceptance =
  { kind: "missing" | "paused" | "accepted" } | { kind: "limited"; retryAfterSeconds: number };

interface ScheduleServices {
  followers: FollowerServices;
  unread: UnreadServices;
  logger: Logger;
  audit: RecordSetting;
  slackChannelError?(owner: DraftOwner, channelId: string): Promise<string | undefined>;
  connectionError(
    owner: ScheduleOwner,
    orgId: OrgId | undefined,
    ids: string[],
  ): Promise<string | undefined>;
  modelPolicy(member: MemberId): Promise<ScheduleModelPolicy>;
  arm(payload: ScheduleOccurrence, timer: TimerKind): Promise<string>;
  /** What a job has settled and holds right now. */
  jobSpend(owner: MemberId, id: string): MicroUsd;
  /** Carl is paused for the whole deployment. */
  paused(): boolean;
  cancel(timerId: string): Promise<boolean>;
  enqueue(job: ScheduleJob): Promise<void>;
  deactivated(member: MemberId): Promise<boolean>;
  /** Whether an admin's choice lets this member use Carl (ADR 0058). */
  mayUse(member: MemberId): Promise<boolean>;
  role(member: MemberId): Promise<MemberRoleLookup>;
  notifyAdmins(schedule: ScheduleRecord, why: string): Promise<void>;
  canManage(member: MemberId): Promise<boolean>;
  validateRecipient(schedule: ScheduleRecord, member: MemberId): Promise<string | undefined>;
  sendOffer(
    schedule: ScheduleRecord,
    member: MemberId,
    id: string,
    beforePost: () => Promise<string | undefined>,
  ): Promise<string | undefined>;
  sendDm(member: MemberId, text: string): Promise<void>;
  /** Lets work finish after the current call has returned. */
  background(work: Promise<void>): void;
  notify(
    report: ScheduleFinish | ScheduleApprovalFailure,
    schedule: ScheduleRecord,
    paused: boolean,
    anchorTs: string | null,
  ): Promise<void>;
}

/**
 * Interval and watch schedules and jobs each have their own timer callback, so a rolled-back
 * deployment drops their timers instead of running them as something else.
 */
export type TimerKind = "clock" | "cadence" | "job";

function timerKind({ rule, job }: Pick<ScheduleRecord, "rule" | "job">): TimerKind {
  return job ? "job" : isCadence(rule) ? "cadence" : "clock";
}

interface CapNotice {
  scheduleId: string;
  claimedAt: number;
}

function draftKey({ channelId, threadTs, memberId }: DraftOwner) {
  return [channelId, threadTs, memberId].map(encodeURIComponent).join(":");
}

const encoder = new TextEncoder();

/** SHA-256 of a webhook secret, hex. Only the hash is stored. */
async function webhookHash(secret: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function newWebhook() {
  const secret = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  return { secret, hash: await webhookHash(secret) };
}

/** Whether an edit already removed the connection or model that stopped an older run. */
function editedAway(
  { connectionIds, model }: ScheduleRecord,
  {
    unavailableConnectionId,
    unavailableModel: used,
  }: Partial<Pick<ScheduleFinish, "unavailableConnectionId" | "unavailableModel">>,
) {
  if (unavailableConnectionId) return !connectionIds.includes(unavailableConnectionId);
  return used !== undefined && !(model && sameModel(model, used));
}

function stopReason(request: ScheduleFinish | ScheduleApprovalFailure) {
  if ("limitMessage" in request && request.limitMessage) return request.limitMessage;
  if (request.pause === "model_unavailable") return "Its model is unavailable.";
  return request.pause === "connection_unavailable"
    ? "One of its connections is unavailable."
    : "A check-in could not run.";
}

/** Incoming event runs avoid timer keys (whole seconds) and manual keys (a minute plus 1 ms). */
function eventOccurrence(after: number) {
  let occurrence = after;
  while (occurrence % 1_000 === 0 || occurrence % 60_000 === 1) occurrence++;
  return occurrence;
}

export class WorkspaceSchedules {
  readonly followers: ScheduleFollowers;
  private readonly watches: ScheduleWatches;
  readonly unread: ScheduleUnread;
  readonly jobs: ScheduleJobs;
  private pending = Promise.resolve();
  private readonly pendingDrafts = new Map<string, Promise<void>>();
  private readonly pendingFailureNotices = new Map<string, number>();

  constructor(
    private readonly sql: Agent<Env>["sql"],
    private readonly storage: DurableObjectStorage,
    private readonly workspaceId: WorkspaceId,
    private readonly services: ScheduleServices,
  ) {
    sql`CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY NOT NULL,
      creator TEXT NOT NULL,
      org_id TEXT,
      channel_id TEXT NOT NULL,
      thread_ts TEXT,
      connection_id TEXT,
      connection_ids TEXT,
      prompt TEXT NOT NULL,
      tz TEXT NOT NULL,
      rule TEXT NOT NULL,
      model TEXT,
      status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done', 'deleted')),
      next_fire_at INTEGER,
      end_at INTEGER,
      timer_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      notes TEXT,
      webhook_hash TEXT,
      cap_notified_at INTEGER,
      failure_notified INTEGER NOT NULL DEFAULT 0
    )`;
    sql`CREATE INDEX IF NOT EXISTS schedules_by_slack_channel
      ON schedules (json_extract(rule, '$.channelId'), created_at)
      WHERE status = 'active' AND json_extract(rule, '$.kind') = 'slack'`;
    const columns = columnNames(sql`PRAGMA table_info(schedules)`);
    if (!columns.has("connection_id")) sql`ALTER TABLE schedules ADD COLUMN connection_id TEXT`;
    if (!columns.has("connection_ids")) sql`ALTER TABLE schedules ADD COLUMN connection_ids TEXT`;
    if (!columns.has("notes")) sql`ALTER TABLE schedules ADD COLUMN notes TEXT`;
    if (!columns.has("webhook_hash")) sql`ALTER TABLE schedules ADD COLUMN webhook_hash TEXT`;
    if (!columns.has("cap_notified_at"))
      sql`ALTER TABLE schedules ADD COLUMN cap_notified_at INTEGER`;
    if (!columns.has("end_at")) sql`ALTER TABLE schedules ADD COLUMN end_at INTEGER`;
    if (!columns.has("model")) sql`ALTER TABLE schedules ADD COLUMN model TEXT`;
    if (!columns.has("edited_by")) sql`ALTER TABLE schedules ADD COLUMN edited_by TEXT`;
    // An interval or watch rule. `rule` holds a timerless webhook rule an older deployment can read.
    if (!columns.has("cadence")) sql`ALTER TABLE schedules ADD COLUMN cadence TEXT`;
    if (!columns.has("job")) sql`ALTER TABLE schedules ADD COLUMN job TEXT`;
    if (!columns.has("revision"))
      sql`ALTER TABLE schedules ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`;
    if (!columns.has("slack_active_since")) {
      storage.transactionSync(() => {
        sql`ALTER TABLE schedules ADD COLUMN slack_active_since INTEGER`;
        // The last update is the earliest safe cutoff when the last resume is unknown.
        sql`UPDATE schedules SET slack_active_since = updated_at
          WHERE status = 'active' AND json_extract(rule, '$.kind') = 'slack'`;
      });
    }
    // Track resumes even when an older deployment writes only status and updated_at.
    sql`CREATE TRIGGER IF NOT EXISTS schedule_slack_activation
      AFTER UPDATE OF status ON schedules
      WHEN NEW.status = 'active' AND OLD.status <> 'active'
        AND json_extract(NEW.rule, '$.kind') = 'slack'
      BEGIN UPDATE schedules SET slack_active_since = NEW.updated_at WHERE id = NEW.id; END`;
    sql`CREATE TRIGGER IF NOT EXISTS schedule_revision
      AFTER UPDATE OF creator, end_at, webhook_hash, prompt, rule, tz,
        model, channel_id, thread_ts, connection_id, org_id ON schedules
      WHEN OLD.creator IS NOT NEW.creator
        OR OLD.end_at IS NOT NEW.end_at
        OR OLD.webhook_hash IS NOT NEW.webhook_hash OR OLD.prompt IS NOT NEW.prompt
        OR OLD.rule IS NOT NEW.rule OR OLD.tz IS NOT NEW.tz OR OLD.model IS NOT NEW.model
        OR OLD.channel_id IS NOT NEW.channel_id OR OLD.thread_ts IS NOT NEW.thread_ts
        OR OLD.connection_id IS NOT NEW.connection_id OR OLD.org_id IS NOT NEW.org_id
      BEGIN UPDATE schedules SET revision = revision + 1 WHERE id = NEW.id; END`;
    sql`CREATE TRIGGER IF NOT EXISTS schedule_connections_revision
      AFTER UPDATE OF connection_ids ON schedules
      WHEN OLD.connection_ids IS NOT NEW.connection_ids
      BEGIN UPDATE schedules SET revision = revision + 1 WHERE id = NEW.id; END`;
    sql`CREATE TRIGGER IF NOT EXISTS schedule_cadence_revision
      AFTER UPDATE OF cadence ON schedules
      WHEN OLD.cadence IS NOT NEW.cadence
      BEGIN UPDATE schedules SET revision = revision + 1 WHERE id = NEW.id; END`;
    // Keep past offer IDs tied to their recipients so old Slack buttons can still get a reply.
    sql`CREATE TABLE IF NOT EXISTS schedule_offers (
      schedule_id TEXT NOT NULL, offer_id TEXT PRIMARY KEY NOT NULL, sender TEXT NOT NULL,
      target TEXT NOT NULL, revision INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      closed INTEGER NOT NULL DEFAULT 0
    )`;
    sql`CREATE INDEX IF NOT EXISTS schedule_offers_open
      ON schedule_offers (schedule_id) WHERE closed = 0`;
    if (!columns.has("failure_notified"))
      sql`ALTER TABLE schedules ADD COLUMN failure_notified INTEGER NOT NULL DEFAULT 0`;
    sql`CREATE TABLE IF NOT EXISTS schedule_drafts (
      key TEXT PRIMARY KEY NOT NULL,
      payload TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`;
    sql`CREATE TABLE IF NOT EXISTS schedule_runs (
      schedule_id TEXT NOT NULL,
      occurrence INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed', 'limited')),
      anchor_ts TEXT,
      attempts INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      trigger TEXT NOT NULL DEFAULT 'timer',
      payload TEXT,
      PRIMARY KEY (schedule_id, occurrence)
    )`;
    const runColumns = columnNames(sql`PRAGMA table_info(schedule_runs)`);
    if (!runColumns.has("followers_dispatched"))
      sql`ALTER TABLE schedule_runs ADD COLUMN followers_dispatched INTEGER NOT NULL DEFAULT 0`;
    if (!runColumns.has("owner")) sql`ALTER TABLE schedule_runs ADD COLUMN owner TEXT`;
    if (!runColumns.has("failure_reason"))
      sql`ALTER TABLE schedule_runs ADD COLUMN failure_reason TEXT`;
    if (!runColumns.has("trigger"))
      sql`ALTER TABLE schedule_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'timer'`;
    if (!runColumns.has("payload")) sql`ALTER TABLE schedule_runs ADD COLUMN payload TEXT`;
    if (!runColumns.has("github_delivery"))
      sql`ALTER TABLE schedule_runs ADD COLUMN github_delivery TEXT`;
    sql`CREATE UNIQUE INDEX IF NOT EXISTS schedule_runs_by_github_delivery
      ON schedule_runs (schedule_id, github_delivery) WHERE github_delivery IS NOT NULL`;
    sql`CREATE TABLE IF NOT EXISTS schedule_slack_refusals (
      schedule_id TEXT NOT NULL, delivery_id TEXT NOT NULL, refused_at INTEGER NOT NULL,
      PRIMARY KEY (schedule_id, delivery_id)
    )`;
    sql`CREATE TABLE IF NOT EXISTS schedule_skips (
      schedule_id TEXT NOT NULL,
      day TEXT NOT NULL,
      trigger TEXT NOT NULL CHECK (trigger IN ('github', 'slack')),
      count INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      PRIMARY KEY (schedule_id, day, trigger)
    )`;
    // What members see in `schedule runs`; schedule_runs stays the delivery state machine.
    storage.transactionSync(() => {
      const legacy =
        sql`SELECT name FROM sqlite_schema
        WHERE name = 'schedule_history' AND instr(sql, '''slack''') = 0`.length > 0;
      if (legacy) sql`ALTER TABLE schedule_history RENAME TO schedule_history_legacy`;
      sql`CREATE TABLE IF NOT EXISTS schedule_history (
        schedule_id TEXT NOT NULL,
        occurrence INTEGER NOT NULL,
        trigger TEXT NOT NULL CHECK (trigger IN ('timer', 'manual', 'webhook', 'github', 'slack', 'test')),
        outcome TEXT NOT NULL CHECK (outcome IN ('done', 'waiting', 'failed', 'limited')),
        cost_micro_usd INTEGER NOT NULL,
        permalink TEXT,
        finished_at INTEGER NOT NULL
      )`;
      if (legacy) {
        sql`INSERT INTO schedule_history
          SELECT * FROM schedule_history_legacy ORDER BY rowid`;
        sql`DROP TABLE schedule_history_legacy`;
      }
      sql`CREATE INDEX IF NOT EXISTS schedule_history_by_schedule
        ON schedule_history (schedule_id, finished_at)`;
    });
    this.watches = new ScheduleWatches(sql);
    this.jobs = new ScheduleJobs(sql, {
      get: (id) => this.get(id),
      setStatus: (schedule, status) => {
        this.updateTimer(schedule, status, null, null);
      },
      spent: (owner, id) => services.jobSpend(owner, id),
    });
    this.followers = new ScheduleFollowers(
      sql,
      (id) => this.plain(id),
      services.followers,
      services.logger,
    );
    this.unread = new ScheduleUnread(
      sql,
      storage,
      workspaceId,
      (id) => this.get(id),
      (schedule) => this.followers.count(schedule) > 0,
      services.unread,
      services.logger,
    );
  }

  private serialize<T>(operation: () => T | Promise<T>) {
    const result = this.pending.then(operation);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // Draft commands for the same thread and member run in order, even during a Slack lookup.
  private inDraftOrder<T>(owner: DraftOwner, operation: () => Promise<T>) {
    const key = draftKey(owner);
    const result = (this.pendingDrafts.get(key) ?? Promise.resolve()).then(operation);
    const clear = () => {
      if (this.pendingDrafts.get(key) === tail) this.pendingDrafts.delete(key);
    };
    const tail = result.then(clear, clear);
    this.pendingDrafts.set(key, tail);
    return result;
  }

  saveDraft(owner: DraftOwner, draft: DraftSchedule) {
    return this.inDraftOrder(owner, async () => {
      const channelRefusal = await this.slackChannelRefusal(owner, draft);
      const checkModel = await this.prepareModelCheck(owner.memberId, draft.model);
      return this.serialize(async () => {
        const refusal =
          this.countRefusal(owner, draft) ??
          channelRefusal ??
          checkModel?.() ??
          (await this.connectionRefusal(owner, owner.orgId, draft.connectionIds));
        if (refusal) {
          this.dropDraft(owner);
          return refusal;
        }
        this.writeDraft(owner, draft);
      });
    });
  }

  private writeDraft(owner: DraftOwner, draft: DraftSchedule | ScheduleEditDraft) {
    this.sql`INSERT INTO schedule_drafts (key, payload, expires_at)
      VALUES (${draftKey(owner)}, ${JSON.stringify({ ...draft, orgId: owner.orgId ?? null })}, ${Date.now() + draftTtlMs})
      ON CONFLICT (key) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at`;
  }

  scheduleForEdit(
    owner: DraftOwner,
    scheduleId: string,
    expectedRevision?: number,
  ): "missing" | "forbidden" | "stale" | { schedule: ScheduleRecord; revision: number } {
    const schedule = this.getInOrg(scheduleId, owner.orgId);
    if (!schedule || schedule.job) return "missing";
    const revision = this.revision(scheduleId);
    if (expectedRevision !== undefined && revision !== expectedRevision) return "stale";
    if (schedule.creator !== owner.memberId) return "forbidden";
    return { schedule, revision };
  }

  saveEditDraft(owner: DraftOwner, draft: ScheduleEditDraft) {
    return this.inDraftOrder(owner, () =>
      this.serialize(async () => {
        const target = this.scheduleForEdit(owner, draft.scheduleId, draft.revision);
        if (typeof target === "string") return target;
        const { schedule } = target;
        const refusal = await this.editRefusal(schedule, draft.edit);
        if (refusal) return refusal;
        if (draft.edit.kind === "time") {
          const timing = scheduleEditTiming(schedule, draft.edit.rule, Date.now());
          if ("error" in timing) return timing;
        }
        this.writeDraft(owner, draft);
      }),
    );
  }

  /** Checks only what the edit changes, so one broken setting can't block fixing another. */
  private async editRefusal(schedule: ScheduleRecord, edit: ScheduleEditDraft["edit"]) {
    const { creator, channelId, orgId } = schedule;
    if (edit.kind === "model") return (await this.prepareModelCheck(creator, edit.model))?.();
    if (edit.kind === "task")
      return this.connectionRefusal(
        { memberId: creator, channelId },
        orgId ?? undefined,
        edit.connectionIds,
      );
  }

  private countRefusal(owner: DraftOwner, { rule, job }: DraftSchedule) {
    if (job) {
      const error = this.jobs.refusal(owner.memberId);
      return error ? ({ kind: "model_refused", error } satisfies ModelRefusal) : undefined;
    }
    if (rule.kind !== "watch") return;
    const { watching } = z.object({ watching: z.int() }).parse(
      this.sql`SELECT COUNT(*) AS watching FROM schedules
        WHERE status IN ('active', 'paused') AND json_extract(cadence, '$.kind') = 'watch'`[0],
    );
    if (watching < watchLimit) return;
    const error = `This workspace already watches ${String(watchLimit)} addresses. Delete one to add another.`;
    return { kind: "model_refused", error } satisfies ModelRefusal;
  }

  private async slackChannelRefusal(owner: DraftOwner, draft: DraftSchedule) {
    if (draft.rule.kind !== "slack") return;
    const error = this.services.slackChannelError
      ? await this.services.slackChannelError(owner, draft.rule.channelId)
      : "Carl couldn't verify that Slack channel.";
    if (error) return { kind: "model_refused", error } satisfies ModelRefusal;
  }

  private async connectionRefusal(owner: ScheduleOwner, orgId: OrgId | undefined, ids: string[]) {
    if (!ids.length) return;
    const error = await this.services.connectionError(owner, orgId, ids);
    if (error) return { kind: "connection_refused", error } satisfies ConnectionRefusal;
  }

  private async prepareModelCheck(memberId: MemberId, model: ModelSpec | null) {
    if (!model) return;
    const policy = await this.services.modelPolicy(memberId);
    return () => {
      const error = scheduleModelError(model, policy);
      if (error) return { kind: "model_refused", error } satisfies ModelRefusal;
    };
  }

  private readDraft(owner: DraftOwner) {
    const row = this.sql`SELECT payload FROM schedule_drafts
      WHERE key = ${draftKey(owner)} AND expires_at > ${Date.now()}`[0];
    if (!row) return;
    const draft = storedScheduleDraft.parse(JSON.parse(draftRow.parse(row).payload));
    if (draft.orgId === (owner.orgId ?? null)) return draft;
  }

  cancelDraft(owner: DraftOwner) {
    return this.inDraftOrder(owner, () =>
      this.serialize(() => {
        if (!this.readDraft(owner)) return false;
        this.dropDraft(owner);
        return true;
      }),
    );
  }

  private dropDraft(owner: DraftOwner) {
    this.sql`DELETE FROM schedule_drafts WHERE key = ${draftKey(owner)}`;
  }

  /**
   * Saves the draft and arms its first timer. A webhook-only schedule has no timer: it is active
   * at once and gets its webhook secret, which only the caller sees.
   */
  async confirmDraft(owner: DraftOwner): Promise<ConfirmResult> {
    const result = await this.confirm(owner);
    if (result.kind !== "saved" || result.schedule.rule.kind !== "watch") return result;
    // The first check saves what the address holds now, so later changes compare with it.
    return { ...result, watchProblem: await this.checkWatch(result.schedule.id) };
  }

  private confirm(owner: DraftOwner): Promise<ConfirmResult> {
    return this.inDraftOrder<ConfirmResult>(owner, async () => {
      const current = this.readDraft(owner);
      if (!current) return { kind: "missing" };
      if ("edit" in current) return this.serialize(() => this.confirmEdit(owner));
      const channelRefusal = await this.slackChannelRefusal(owner, current);
      if (channelRefusal) return channelRefusal;
      const checkModel = await this.prepareModelCheck(owner.memberId, current.model);
      return this.serialize(async () => {
        const draft = this.readDraft(owner);
        if (!draft || "edit" in draft) return { kind: "missing" };
        const refusal =
          this.countRefusal(owner, draft) ??
          checkModel?.() ??
          (await this.connectionRefusal(owner, owner.orgId, draft.connectionIds));
        if (refusal) return refusal;
        const now = Date.now();
        const webhook = draft.rule.kind === "webhook" ? await newWebhook() : undefined;
        const next = nextFire(draft.rule, draft.tz, now, draft.endAt) ?? null;
        if (
          next === null &&
          !webhook &&
          draft.rule.kind !== "github" &&
          draft.rule.kind !== "slack"
        ) {
          this.dropDraft(owner);
          return { kind: "elapsed" };
        }
        const schedule = await this.insert(owner, draft, next, webhook?.hash);
        this.dropDraft(owner);
        // A job's first check-in starts at once instead of a test run.
        if (schedule.job) await this.runSoon(schedule.id);
        return { kind: "saved", schedule, secret: webhook?.secret };
      });
    });
  }

  private async confirmEdit(owner: DraftOwner): Promise<ConfirmResult> {
    const draft = this.readDraft(owner);
    if (!draft || !("edit" in draft)) return { kind: "missing" };
    const { scheduleId: id, edit } = draft;
    const target = this.scheduleForEdit(owner, id, draft.revision);
    if (typeof target === "string") {
      this.dropDraft(owner);
      return { kind: "edit_conflict", reason: target, id };
    }
    const refusal = await this.editRefusal(target.schedule, edit);
    if (refusal) return refusal;
    const invalid = await applyScheduleEdit(this.storage, this.services, target.schedule, edit);
    this.dropDraft(owner);
    if (invalid) return { kind: "edit_refused", error: invalid.error };
    // The creator hears about a failure once until a run succeeds. An edit may not have fixed it.
    this.sql`UPDATE schedules SET failure_notified = 0, edited_by = ${owner.memberId}
      WHERE id = ${id}`;
    this.pendingFailureNotices.delete(id);
    const schedule = this.get(id);
    if (!schedule) throw new UpstreamError("The saved schedule could not be read");
    this.services.audit(owner.orgId, owner.memberId, { kind: "schedule", action: "changed", id });
    return { kind: "edited", schedule };
  }

  /**
   * Saves a schedule set up on the web, where the form is the preview and there is no draft.
   * Sending the same form twice finds the first one instead of adding a second.
   */
  async create(owner: ScheduleOwner, draft: StoredDraft): Promise<CreateResult> {
    const checkModel = await this.prepareModelCheck(owner.memberId, draft.model);
    return this.serialize(async () => {
      const refusal =
        checkModel?.() ??
        (await this.connectionRefusal(owner, draft.orgId ?? undefined, draft.connectionIds));
      if (refusal) return refusal;
      const next = nextFire(draft.rule, draft.tz, Date.now(), draft.endAt);
      if (next === undefined) return { kind: "elapsed" };
      const [same] = this.sql`SELECT * FROM schedules WHERE status = 'active'
        AND creator = ${owner.memberId} AND org_id IS ${draft.orgId}
        AND channel_id = ${owner.channelId}
        AND COALESCE(connection_ids, CASE WHEN connection_id IS NULL THEN '[]' ELSE json_array(connection_id) END)
          = ${JSON.stringify(draft.connectionIds)}
        AND thread_ts IS ${draft.threadTs} AND tz = ${draft.tz}
        AND prompt = ${draft.prompt} AND rule = ${JSON.stringify(draft.rule)} AND end_at IS ${draft.endAt}
        AND model IS ${draft.model === null ? null : JSON.stringify(draft.model)}`.map(decode);
      if (same) return { kind: "saved", schedule: same };
      return { kind: "saved", schedule: await this.insert(owner, draft, next) };
    });
  }

  private async insert(
    owner: ScheduleOwner,
    draft: StoredDraft,
    next: number | null,
    webhookHash?: string,
  ) {
    const now = Date.now();
    let id = shortId();
    while (this.get(id)) id = shortId();
    const job = newJobState(draft);
    const { rule, cadence } = job
      ? { rule: '{"kind":"webhook"}', cadence: null }
      : encodeScheduleRule(draft.rule);
    const timer =
      next === null
        ? null
        : await this.services.arm(
            { scheduleId: id, occurrence: next },
            timerKind({ rule: draft.rule, job }),
          );
    const { legacyId, connectionIds } = encodeScheduleConnections(draft.connectionIds);
    this.sql`INSERT INTO schedules (
        id, creator, org_id, channel_id, thread_ts, connection_id, connection_ids, prompt, tz, rule, status,
        next_fire_at, timer_id, created_at, updated_at, webhook_hash, end_at, model, cadence, job
      ) VALUES (
        ${id}, ${owner.memberId}, ${draft.orgId}, ${owner.channelId}, ${draft.threadTs}, ${legacyId}, ${connectionIds},
        ${draft.prompt}, ${draft.tz}, ${rule}, 'active', ${next}, ${timer}, ${now}, ${now},
        ${webhookHash ?? null}, ${draft.endAt}, ${draft.model === null ? null : JSON.stringify(draft.model)},
        ${cadence}, ${job === null ? null : JSON.stringify(job)}
      )`;
    const schedule = this.get(id);
    if (!schedule) throw new UpstreamError("The saved schedule could not be read");
    this.services.audit(draft.orgId ?? undefined, owner.memberId, {
      kind: "schedule",
      action: "created",
      id,
    });
    return schedule;
  }

  list({ orgId, channelId, memberId, isAdmin }: ScheduleList) {
    return this.sql`SELECT * FROM schedules WHERE org_id IS ${orgId ?? null}
      AND status <> 'deleted' AND (${Number(isAdmin)} = 1 OR creator = ${memberId} OR channel_id = ${channelId ?? null})
      ORDER BY created_at DESC, id`.map(decode);
  }

  get(id: string) {
    const row = this.sql`SELECT * FROM schedules WHERE id = ${id}`[0];
    return row ? decode(row) : undefined;
  }

  /** A schedule that isn't a job. Jobs have no webhook, followers, handover or schedule edits. */
  private plain(id: string) {
    const schedule = this.get(id);
    return schedule?.job ? undefined : schedule;
  }

  private async stop(schedule: ScheduleRecord, status: "paused" | "deleted", actor?: MemberId) {
    this.storage.transactionSync(() => {
      this.updateTimer(schedule, status, null, null);
      if (status === "deleted") {
        this.sql`UPDATE schedule_runs SET payload = NULL WHERE schedule_id = ${schedule.id}`;
        this.followers.removeSchedule(schedule);
        this.watches.remove(schedule.id);
      }
    });
    if (actor && schedule.status !== status)
      this.services.audit(schedule.orgId ?? undefined, actor, {
        kind: "schedule",
        action: status,
        id: schedule.id,
      });
    if (schedule.timerId) await this.services.cancel(schedule.timerId);
  }

  private updateTimer(
    schedule: ScheduleRecord,
    status: ScheduleRecord["status"],
    next: number | null,
    timer: string | null,
  ) {
    const resumed = status === "active" && schedule.status !== "active";
    this.sql`UPDATE schedules SET status = ${status}, next_fire_at = ${next},
      timer_id = ${timer}, end_at = ${schedule.endAt}, updated_at = ${Date.now()},
      failure_notified = CASE WHEN ${Number(resumed)} = 1 THEN 0 ELSE failure_notified END
      WHERE id = ${schedule.id}`;
    if (resumed) {
      this.pendingFailureNotices.delete(schedule.id);
      this.watches.recover(schedule.id);
    }
  }

  private async armAfter(schedule: ScheduleRecord, after: number) {
    if (
      schedule.rule.kind === "webhook" ||
      schedule.rule.kind === "github" ||
      schedule.rule.kind === "slack"
    ) {
      this.updateTimer(schedule, "active", null, null);
      return "active";
    }
    const occurrence = nextFire(schedule.rule, schedule.tz, after, schedule.endAt);
    if (occurrence === undefined) {
      this.updateTimer(schedule, "done", null, null);
      return "done";
    }
    const timer = await this.services.arm(
      { scheduleId: schedule.id, occurrence },
      timerKind(schedule),
    );
    this.updateTimer(schedule, "active", occurrence, timer);
    return "active";
  }

  private async replaceTimer(schedule: ScheduleRecord, now: number, actor: MemberId) {
    const status = await this.armAfter(schedule, now);
    // The SDK reuses an existing timer for the same callback and occurrence.
    if (schedule.timerId && this.get(schedule.id)?.timerId !== schedule.timerId)
      await this.services.cancel(schedule.timerId);
    if (status === "active" && schedule.status !== "active")
      this.services.audit(schedule.orgId ?? undefined, actor, {
        kind: "schedule",
        action: "resumed",
        id: schedule.id,
      });
    return status;
  }

  /** The schedule if the change's member may change it: its creator or an admin. */
  private changeable(change: Omit<ScheduleChange, "action">) {
    const schedule = this.getInOrg(change.scheduleId, change.orgId);
    if (!schedule) return "missing";
    if (schedule.creator !== change.memberId && !change.isAdmin) return "forbidden";
    return schedule;
  }

  private getInOrg(id: string, orgId: OrgId | undefined) {
    const schedule = this.get(id);
    if (schedule?.orgId === (orgId ?? null) && schedule.status !== "deleted") return schedule;
  }

  private revision(id: string) {
    return revisionRow.parse(this.sql`SELECT revision FROM schedules WHERE id = ${id}`[0]).revision;
  }

  async offerHandover(raw: z.input<typeof handoverRequest>) {
    const { scheduleId: id, memberId: sender, orgId, target } = handoverRequest.parse(raw);
    const missing = "I couldn't find that schedule.";
    const schedule = this.plain(id);
    if (!schedule || schedule.status === "deleted" || schedule.orgId !== (orgId ?? null))
      return missing;
    const revision = this.revision(id);
    const isAdmin = sender !== schedule.creator && (await this.services.canManage(sender));
    if (sender !== schedule.creator && !isAdmin)
      return "Only the schedule creator or a workspace admin can offer or cancel a handover.";
    if (target === null) {
      return this.serialize(() => {
        const current = this.get(id);
        if (!current || current.status === "deleted" || current.orgId !== (orgId ?? null))
          return missing;
        if (current.creator !== sender && !isAdmin)
          return "Only the schedule creator or a workspace admin can offer or cancel a handover.";
        this.dropOffer(id);
        this.services.audit(orgId, sender, { kind: "schedule", action: "handover_cancelled", id });
        return "Handover offer cancelled.";
      });
    }
    if (schedule.status === "done") return "This schedule has finished.";
    if (target === schedule.creator) return "That member already owns this schedule.";
    const error = await this.services.validateRecipient(schedule, target);
    if (error) return error;
    const refusal = (await this.prepareModelCheck(target, schedule.model))?.();
    if (refusal) return refusal.error;
    const offerId = crypto.randomUUID();
    // The recipient can click while Slack is still returning the DM response.
    const stored = await this.serialize(() => {
      const current = this.get(id);
      if (
        !current ||
        current.status === "done" ||
        current.status === "deleted" ||
        this.revision(id) !== revision
      )
        return false;
      this.storage.transactionSync(() => {
        this.dropOffer(id);
        this
          .sql`INSERT INTO schedule_offers (schedule_id, offer_id, sender, target, revision, expires_at)
          VALUES (${id}, ${offerId}, ${sender}, ${target}, ${revision}, ${Date.now() + offerTtl})`;
      });
      return true;
    });
    if (!stored) return "The schedule changed. Send a new offer.";
    let failure: string | undefined;
    try {
      failure = await this.services.sendOffer(schedule, target, offerId, async () => {
        const accessError = await this.services.validateRecipient(schedule, target);
        if (accessError) return accessError;
        const open = this
          .sql`SELECT 1 FROM schedule_offers o JOIN schedules s ON s.id = o.schedule_id
          WHERE o.offer_id = ${offerId} AND o.closed = 0 AND o.expires_at > ${Date.now()}
          AND o.revision = s.revision AND s.status NOT IN ('done', 'deleted')`;
        if (!open.length) return "The schedule or offer changed. Send a new offer.";
      });
    } catch (error) {
      this.services.logger.warn("schedule.handover.dm_failed", { code: errorCode(error) });
      failure = "I couldn't send the handover offer by DM.";
    }
    if (failure) {
      await this.serialize(() => {
        this.sql`UPDATE schedule_offers SET closed = 1 WHERE offer_id = ${offerId}`;
      });
      return failure;
    }
    this.services.audit(orgId, sender, { kind: "schedule", action: "handover_offered", id });
    return "I sent the handover offer by DM.";
  }

  private dropOffer(id: string) {
    this.sql`UPDATE schedule_offers SET closed = 1 WHERE schedule_id = ${id} AND closed = 0`;
  }

  async decideHandover(raw: z.input<typeof handoverDecision>) {
    const { scheduleId: id, offerId, memberId: target, decision } = handoverDecision.parse(raw);
    const readOffer = () => {
      const row = this.sql`SELECT * FROM schedule_offers
        WHERE schedule_id = ${id} AND offer_id = ${offerId} AND target = ${target}`[0];
      return row ? offerRow.parse(row) : undefined;
    };
    const check = (offer: z.infer<typeof offerRow>, schedule: ScheduleRecord | undefined) => {
      if (offer.closed || offer.expires_at <= Date.now())
        return "This offer is no longer open. Ask for a new offer.";
      if (!schedule || schedule.status === "deleted" || schedule.status === "done")
        return "The schedule is no longer available.";
      if (decision === "accept" && this.revision(id) !== offer.revision)
        return "The schedule changed. Ask for a new offer.";
    };
    const initialOffer = readOffer();
    if (!initialOffer) return;
    const initialSchedule = this.get(id);
    const initialError = check(initialOffer, initialSchedule);
    if (initialError) return this.notify(target, initialError);
    let validationError: string | undefined;
    if (decision === "accept" && initialSchedule) {
      validationError = await this.services.validateRecipient(initialSchedule, target);
      validationError ??= (await this.prepareModelCheck(target, initialSchedule.model))?.()?.error;
    }
    const result = await this.serialize(() => {
      const offer = readOffer();
      if (!offer) return;
      const schedule = this.get(id);
      const error = check(offer, schedule) ?? validationError;
      if (error) return { text: error };
      if (!schedule) return;
      this.storage.transactionSync(() => {
        if (decision === "accept") {
          this.sql`UPDATE schedule_runs SET owner = ${schedule.creator}
            WHERE schedule_id = ${id} AND owner IS NULL`;
          this.sql`UPDATE schedules SET creator = ${target}, webhook_hash = NULL,
            failure_notified = 0,
            updated_at = ${Date.now()} WHERE id = ${id}`;
          this.watches.recover(id);
        }
        this.dropOffer(id);
      });
      if (decision === "accept") this.pendingFailureNotices.delete(id);
      this.services.audit(schedule.orgId ?? undefined, target, {
        kind: "schedule",
        action: decision === "accept" ? "handover_accepted" : "handover_declined",
        id,
      });
      return {
        schedule,
        sender: offer.sender,
        text:
          decision === "accept"
            ? `You now own schedule ${id}. Carl charges new runs to you.${
                schedule.webhook
                  ? ` The old webhook URL has been revoked. Use \`schedule webhook ${id}\` to get a new one.`
                  : ""
              }`
            : `You declined the handover of schedule ${id}.`,
      };
    });
    if (!result) return;
    await this.notify(target, result.text);
    if (decision === "accept" && result.schedule) await this.followers.refresh(result.schedule);
    if (result.schedule && result.sender) {
      const recipients = new Set([result.schedule.creator, result.sender]);
      recipients.delete(target);
      for (const recipient of recipients) {
        await this.notify(
          recipient,
          `The handover of schedule ${id} was ${decision === "accept" ? "accepted" : "declined"}.`,
        );
      }
    }
  }

  private async notify(member: MemberId, text: string) {
    try {
      await this.services.sendDm(member, text);
    } catch (error) {
      this.services.logger.warn("schedule.handover.notice_failed", { code: errorCode(error) });
    }
  }

  change(change: ScheduleChange): Promise<ChangeResult> {
    return this.serialize(async () => {
      const schedule = this.changeable(change);
      if (typeof schedule === "string") return schedule;
      switch (change.action) {
        case "run": {
          if (schedule.status === "paused") return "paused";
          if (schedule.rule.kind === "github") return "github only";
          if (schedule.rule.kind === "slack") return "slack only";
          // Computed fire times are whole seconds. Offset manual keys by one millisecond.
          const occurrence = Math.floor(Date.now() / 60_000) * 60_000 + 1;
          let payload: string | undefined;
          if (schedule.rule.kind === "watch") {
            const { baseline } = this.watches.read(schedule.id);
            if (!baseline) return "unchecked";
            payload = watchSnapshot(schedule.rule.url, baseline);
          }
          if (schedule.job && schedule.status === "done") return "done";
          if (
            ((isCadence(schedule.rule) || schedule.job) && this.busy(schedule.id, occurrence)) ||
            this.jobs.waits(schedule)
          )
            return "busy";
          if (!this.insertRun(schedule.id, occurrence, "manual", payload)) return "already queued";
          return (await this.enqueue({ scheduleId: schedule.id, occurrence }))
            ? "queued"
            : "pending";
        }
        case "pause":
          if (change.unavailableModel && editedAway(schedule, change)) return schedule.status;
          if (schedule.status !== "done") {
            await this.stop(schedule, "paused", change.memberId);
            this.jobs.noteStop(schedule.id, "A member paused it.");
            return "paused";
          }
          return "done";
        case "delete":
          await this.stop(schedule, "deleted", change.memberId);
          return "deleted";
        case "resume": {
          const now = Date.now();
          if (schedule.job && schedule.status === "done") return "done";
          if (schedule.status === "paused") this.jobs.resumed(schedule.id);
          if (
            schedule.endAt !== null &&
            nextFire(schedule.rule, schedule.tz, now, schedule.endAt) === undefined
          )
            return now >= schedule.endAt ? "expired" : "ended";
          return this.replaceTimer(schedule, now, change.memberId);
        }
      }
    });
  }

  changeEndDate(change: ScheduleEndDateChange): Promise<EndDateResult> {
    return this.serialize(async () => {
      const schedule = this.changeable(change);
      if (typeof schedule === "string") return { kind: schedule };
      if (!isRepeating(schedule.rule))
        return { kind: "invalid", message: "Only recurring schedules can have an end date." };
      if (schedule.job && (change.endDate === null || schedule.status === "done"))
        return {
          kind: "invalid",
          message:
            change.endDate === null
              ? "A job needs an end date."
              : "This job has ended. Ask Carl to start a new one.",
        };
      const now = Date.now();
      const armedOccurrence =
        schedule.status === "active" && schedule.timerId ? schedule.nextFireAt : null;
      const end =
        change.endDate === null
          ? { endAt: null }
          : parseScheduleEndDate(change.endDate, schedule.rule, now, schedule.tz, armedOccurrence);
      if ("error" in end) return { kind: "invalid", message: end.error };
      const updated = { ...schedule, endAt: end.endAt };
      if (
        schedule.status === "done" ||
        (end.endAt !== null && armedOccurrence !== null && armedOccurrence >= end.endAt)
      )
        await this.replaceTimer(updated, now, change.memberId);
      else if (schedule.endAt !== end.endAt)
        this.updateTimer(updated, schedule.status, schedule.nextFireAt, schedule.timerId);
      return end.endAt === null
        ? { kind: "cleared" }
        : { kind: "saved", date: formatScheduleEnd(end.endAt, schedule.tz) };
    });
  }

  /** Creates or rotates a schedule's webhook secret, or removes it. Rotating ends the old URL. */
  changeWebhook(change: WebhookChange): Promise<WebhookChangeResult> {
    return this.serialize(async () => {
      const schedule = this.changeable(change);
      if (typeof schedule === "string") return { kind: schedule };
      if (schedule.job) return { kind: "missing" };
      if (schedule.rule.kind === "github") return { kind: "github only" };
      if (schedule.rule.kind === "slack") return { kind: "slack only" };
      if (schedule.rule.kind === "watch") return { kind: "watch only" };
      if (change.action === "delete") {
        if (!schedule.webhook) return { kind: "none" };
        // Without its webhook, a webhook-only schedule could never run.
        if (schedule.rule.kind === "webhook") return { kind: "webhook only" };
      }
      const webhook = change.action === "create" ? await newWebhook() : null;
      this.setWebhookHash(schedule.id, webhook?.hash ?? null);
      const action = webhook
        ? schedule.webhook
          ? "webhook_rotated"
          : "webhook_created"
        : "webhook_removed";
      this.services.audit(change.orgId, change.memberId, {
        kind: "schedule",
        action,
        id: schedule.id,
      });
      return webhook
        ? { kind: "created", secret: webhook.secret, rotated: schedule.webhook }
        : { kind: "deleted" };
    });
  }

  private setWebhookHash(id: string, hash: string | null) {
    this.sql`UPDATE schedules SET webhook_hash = ${hash}, updated_at = ${Date.now()}
      WHERE id = ${id}`;
  }

  /**
   * Queues a run for a webhook request. Unknown schedules, missing webhooks and wrong secrets look
   * the same to the caller. The secret is checked before the rate limit, so only holders of the
   * URL use up its quota.
   */
  acceptWebhook({ scheduleId, secret, payload }: ScheduleWebhookCall): Promise<WebhookAcceptance> {
    return this.serialize(async () => {
      const schedule = this.get(scheduleId);
      const row = this.sql`SELECT webhook_hash FROM schedules WHERE id = ${scheduleId}`[0];
      const stored = row && hashRow.parse(row).webhook_hash;
      if (!schedule || schedule.status === "deleted" || !stored) return { kind: "missing" };
      const expected = encoder.encode(stored);
      const actual = encoder.encode(await webhookHash(secret));
      if (!crypto.subtle.timingSafeEqual(expected, actual)) return { kind: "missing" };
      const now = Date.now();
      if (schedule.endAt !== null && (schedule.status === "done" || now >= schedule.endAt))
        return { kind: "missing" };
      if (schedule.status === "paused") return { kind: "paused" };

      return this.enqueueEvent(scheduleId, "webhook", payload);
    });
  }

  hasSelfHostedGitHubSchedule(repo: string) {
    return (
      this.sql`SELECT 1 FROM schedules WHERE org_id IS NULL
        AND status = 'active' AND json_extract(rule, '$.kind') = 'github'
        AND lower(json_extract(rule, '$.repo')) = ${repo.toLowerCase()} LIMIT 1`.length > 0
    );
  }

  acceptGitHub({ orgId, event, deliveryId }: ScheduleGitHubCall) {
    const notices: CapNotice[] = [];
    const dispatch = this.serialize(async () => {
      const repo = event.repo.toLowerCase();
      const labels = new Set(
        (event.addedLabel === undefined ? event.labels : [event.addedLabel]).map((label) =>
          label.toLowerCase(),
        ),
      );
      const schedules = this.sql`SELECT * FROM schedules WHERE org_id IS ${orgId ?? null}
        AND status = 'active' AND json_extract(rule, '$.kind') = 'github'
        AND lower(json_extract(rule, '$.repo')) = ${repo}
        AND json_extract(rule, '$.event') = ${event.event}`.map(decode);
      const payload = githubRunPayload(event);
      for (const { id, rule } of schedules) {
        if (rule.kind !== "github" || (rule.label && !labels.has(rule.label.toLowerCase())))
          continue;
        const result = await this.enqueueEvent(id, "github", payload, deliveryId);
        if (result.kind === "limited") {
          this.services.logger.info("schedule.github.limited", {
            workspaceId: this.workspaceId,
            scheduleId: id,
          });
          this.claimCapNotice(id, notices);
        }
      }
    });
    // GitHub drops webhook requests after ten seconds, so a slow DM must not delay the response.
    return dispatch.finally(() => {
      this.services.background(this.sendCapNotices("github", notices));
    });
  }

  hasActiveSlackSchedule(channelId: string) {
    return (
      this.sql`SELECT 1 FROM schedules WHERE status = 'active'
        AND json_extract(rule, '$.kind') = 'slack'
        AND json_extract(rule, '$.channelId') = ${channelId} LIMIT 1`.length > 0
    );
  }

  acceptSlack(
    event: SlackScheduleMessage,
    resolveInstall: () => Promise<
      { orgId?: OrgId; installedAt?: number; botUserId: MemberId; url?: string } | undefined
    >,
  ) {
    const notices: CapNotice[] = [];
    const dispatch = this.serialize(async () => {
      const { channelId, ts, user, eventId } = event;
      // Slack timestamps have six fractional digits. The stored cutoff is in whole milliseconds.
      const sentAt = Number(ts.replace(".", "").slice(0, -3));
      const rows = this.sql`SELECT * FROM schedules WHERE status = 'active'
        AND json_extract(rule, '$.kind') = 'slack'
        AND json_extract(rule, '$.channelId') = ${channelId}
        AND COALESCE(slack_active_since, created_at) <= ${sentAt}`;
      if (!rows.length) return;
      const text = decodeSlackMessage(event.text);
      const matches = rows
        .map(decode)
        .filter(({ rule }) => rule.kind === "slack" && matchesSlackKeyword(text, rule.keyword));
      if (!matches.length) return;
      const install = await resolveInstall();
      if (
        !install ||
        sentAt < (install.installedAt ?? 0) ||
        install.botUserId === user ||
        event.text.includes(`<@${install.botUserId}>`) ||
        event.text.includes(`<@${install.botUserId}|`) ||
        !(await this.services.mayUse(user))
      )
        return;
      const role = await this.services.role(user);
      // Guests can't ask Carl directly, so their messages can't start his work either. The queue
      // tries again when Slack couldn't say who wrote the message.
      if (role === "lookup_failed") throw new UpstreamError("Slack could not confirm the author");
      if (role === "ineligible") return;
      const permalink =
        install.url && new URL(`/archives/${channelId}/p${ts.replace(".", "")}`, install.url).href;
      const data = { text: text.trim().slice(0, 4_000), authorId: user, channelId, ts, permalink };
      let payload = JSON.stringify(data);
      if (payload.length > scheduleWebhookBodyLimit) {
        const budget = scheduleWebhookBodyLimit - JSON.stringify({ ...data, text: "" }).length;
        payload = JSON.stringify({ ...data, text: data.text.slice(0, Math.floor(budget / 6)) });
      }
      const deliveryId = `slack:${channelId}:${ts}`;
      let failed = false;
      for (const { id, orgId } of matches) {
        if (orgId !== (install.orgId ?? null)) continue;
        try {
          const refused = this.sql`SELECT 1 FROM schedule_slack_refusals
            WHERE schedule_id = ${id} AND delivery_id = ${deliveryId}`;
          if (refused.length) continue;
          const result = await this.enqueueEvent(id, "slack", payload, deliveryId);
          if (result.kind === "limited") {
            this.services.logger.info("schedule.slack.limited", {
              workspaceId: this.workspaceId,
              scheduleId: id,
              eventId,
            });
            this.claimCapNotice(id, notices);
          }
        } catch (error) {
          failed = true;
          this.services.logger.warn("schedule.slack.dispatch_failed", {
            workspaceId: this.workspaceId,
            scheduleId: id,
            eventId,
            code: errorCode(error),
          });
        }
      }
      if (failed) return "retry";
    });
    return dispatch.finally(() => this.sendCapNotices("slack", notices));
  }

  private claimCapNotice(scheduleId: string, notices: CapNotice[]) {
    const claimedAt = Date.now();
    const [claimed] = this.sql`UPDATE schedules SET cap_notified_at = ${claimedAt}
      WHERE id = ${scheduleId}
        AND (cap_notified_at IS NULL OR cap_notified_at <= ${claimedAt - webhookWindowMs})
      RETURNING id`;
    if (claimed) notices.push({ scheduleId, claimedAt });
  }

  private async sendCapNotices(trigger: "github" | "slack", notices: CapNotice[]) {
    await Promise.all(
      notices.map(async ({ scheduleId, claimedAt }) => {
        const fields = { workspaceId: this.workspaceId, scheduleId };
        try {
          const schedule = this.get(scheduleId);
          if (schedule) {
            const text = scheduleCapNotice(scheduleId, trigger, webhookRunsPerWindow);
            await this.services.sendDm(schedule.creator, text);
          }
        } catch (error) {
          this.services.logger.warn("schedule.cap_notice.failed", {
            ...fields,
            code: errorCode(error),
          });
          try {
            this.sql`UPDATE schedules SET cap_notified_at = NULL
              WHERE id = ${scheduleId} AND cap_notified_at = ${claimedAt}`;
          } catch (error) {
            this.services.logger.warn("schedule.cap_notice.release_failed", {
              ...fields,
              code: errorCode(error),
            });
          }
        }
      }),
    );
  }

  // The legacy column also holds namespaced Slack message IDs.
  private hasEventDelivery(scheduleId: string, deliveryId: string | undefined) {
    return (
      deliveryId !== undefined &&
      this.sql`SELECT 1 FROM schedule_runs
        WHERE schedule_id = ${scheduleId} AND github_delivery = ${deliveryId}`.length > 0
    );
  }

  private async enqueueEvent(
    scheduleId: string,
    trigger: "github" | "webhook" | "slack",
    payload: string,
    deliveryId?: string,
  ): Promise<WebhookAcceptance> {
    if (this.hasEventDelivery(scheduleId, deliveryId)) return { kind: "accepted" };
    const now = Date.now();
    const { runs, oldest } = this.runsInWindow(scheduleId, trigger, now);
    if (runs >= webhookRunsPerWindow) {
      if (trigger === "slack" && deliveryId !== undefined)
        this.sql`INSERT INTO schedule_slack_refusals (schedule_id, delivery_id, refused_at)
          VALUES (${scheduleId}, ${deliveryId}, ${now})`;
      if (trigger !== "webhook") this.recordSkip(scheduleId, trigger, now);
      const retryAfterMs = (oldest ?? now) + webhookWindowMs - now;
      return { kind: "limited", retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)) };
    }
    let occurrence = eventOccurrence(now);
    while (!this.insertRun(scheduleId, occurrence, trigger, payload, deliveryId)) {
      if (this.hasEventDelivery(scheduleId, deliveryId)) return { kind: "accepted" };
      occurrence = eventOccurrence(occurrence + 1);
    }
    // A failed send leaves the run queued; the hourly cleanup sends it again.
    await this.enqueue({ scheduleId, occurrence });
    return { kind: "accepted" };
  }

  private recordSkip(scheduleId: string, trigger: "github" | "slack", now: number) {
    const day = new Date(now).toISOString().slice(0, 10);
    try {
      this.sql`INSERT INTO schedule_skips (schedule_id, day, trigger, count, last_at)
        VALUES (${scheduleId}, ${day}, ${trigger}, 1, ${now})
        ON CONFLICT (schedule_id, day, trigger) DO UPDATE SET
          count = count + 1, last_at = MAX(last_at, excluded.last_at)`;
    } catch (error) {
      this.services.logger.warn("schedule.skip_count.failed", {
        workspaceId: this.workspaceId,
        scheduleId,
        trigger,
        code: errorCode(error),
      });
    }
  }

  private runsInWindow(scheduleId: string, trigger: ScheduleTrigger, now: number) {
    return countRow.parse(
      this.sql`SELECT COUNT(*) AS runs, MIN(occurrence) AS oldest FROM schedule_runs
        WHERE schedule_id = ${scheduleId} AND trigger = ${trigger}
          AND occurrence > ${now - webhookWindowMs}`[0],
    );
  }

  /** Another of this schedule's runs is waiting or running. One stuck for 15 minutes is ignored. */
  private busy(scheduleId: string, occurrence: number) {
    return (
      this.sql`SELECT 1 FROM schedule_runs WHERE schedule_id = ${scheduleId}
        AND occurrence <> ${occurrence} AND state IN ('queued', 'running')
        AND updated_at > ${Date.now() - staleRunMs}`.length > 0
    );
  }

  private due({ scheduleId, occurrence }: ScheduleOccurrence, timerId?: string) {
    const schedule = this.get(scheduleId);
    if (
      schedule?.status !== "active" ||
      schedule.nextFireAt !== occurrence ||
      !schedule.timerId ||
      (timerId !== undefined && schedule.timerId !== timerId)
    )
      return;
    return schedule;
  }

  /**
   * Reads a watched address and starts a run only if it changed, so a check without a change costs
   * nothing and posts nothing. With a timer's occurrence it also arms the next check. Returns why
   * the read failed.
   */
  private async checkWatch(scheduleId: string, occurrence?: number) {
    const schedule = this.get(scheduleId);
    if (schedule?.status !== "active" || schedule.rule.kind !== "watch") return;
    const { url, minutes } = schedule.rule;
    const paused = this.services.paused();
    const { baseline, validators } = this.watches.read(scheduleId);
    let read: (ReturnType<typeof compareWatch> & WatchValidators) | undefined;
    let problem: string | undefined;
    if (!paused) {
      try {
        const response = await fetchWatched(url, validators);
        if (response.kind === "content")
          read = { ...response, ...compareWatch(url, response, baseline) };
      } catch (error) {
        // Anything else, such as markup the parser chokes on, counts as a failed check too, so
        // the next one is still armed.
        if (!(error instanceof WatchError))
          this.services.logger.warn("schedule.watch.check_failed", { code: errorCode(error) });
        problem = error instanceof WatchError ? error.message : "Carl couldn't read what it sent.";
      }
    }
    const notice = await this.serialize(async () => {
      const current = this.get(scheduleId);
      // Paused, deleted or re-armed while Carl was reading.
      if (current?.status !== "active" || current.timerId !== schedule.timerId) return;
      let failures = 0;
      let notify = false;
      if (problem !== undefined) ({ failures, notify } = this.watches.fail(scheduleId));
      else if (read) await this.applyWatch(scheduleId, read, occurrence);
      else if (!paused) this.watches.recover(scheduleId);
      if (occurrence !== undefined) {
        // `nextFire` returns the first boundary after its time, so take one interval back.
        const wait = watchDelay(minutes, failures) - minutes * 60_000;
        await this.armAfter(current, Math.max(Date.now(), occurrence) + wait);
      }
      return notify ? { member: current.creator, failures } : undefined;
    });
    if (notice) {
      try {
        await this.services.sendDm(
          notice.member,
          `Schedule ${scheduleId} couldn't read the address it watches ${String(notice.failures)} times in a row. ${problem ?? ""} Carl keeps checking, less often, and won't message you again until it works and then fails again. To stop it, run \`@carl schedule pause ${scheduleId}\`.`,
        );
      } catch (error) {
        this.watches.setNotified(scheduleId, false);
        this.services.logger.warn("schedule.watch.notice_failed", { code: errorCode(error) });
      }
    }
    return problem;
  }

  private async applyWatch(
    scheduleId: string,
    read: ReturnType<typeof compareWatch> & WatchValidators,
    occurrence: number | undefined,
  ) {
    const { baseline, change } = read;
    if (change === undefined) {
      this.watches.save(scheduleId, baseline, read);
      return;
    }
    if (occurrence === undefined) return;
    // Keeping the old baseline means the next check finds this change again.
    if (this.busy(scheduleId, occurrence)) return;
    if (this.runsInWindow(scheduleId, "timer", Date.now()).runs >= webhookRunsPerWindow) {
      this.services.logger.info("schedule.watch.limited", {
        workspaceId: this.workspaceId,
        scheduleId,
      });
      return;
    }
    this.storage.transactionSync(() => {
      this.insertRun(scheduleId, occurrence, "timer", change);
      this.watches.save(scheduleId, baseline, read);
    });
    // A failed send leaves the run queued; the hourly cleanup sends it again.
    await this.enqueue({ scheduleId, occurrence });
  }

  async fire(payload: ScheduleOccurrence, timerId?: string) {
    if (this.due(payload, timerId)?.rule.kind === "watch") {
      await this.checkWatch(payload.scheduleId, payload.occurrence);
      return;
    }
    await this.serialize(async () => {
      const { scheduleId, occurrence } = payload;
      const schedule = this.due(payload, timerId);
      if (!schedule) return;
      const skip =
        (schedule.rule.kind === "interval" || schedule.job !== null) &&
        (this.services.paused() || this.busy(scheduleId, occurrence) || this.jobs.waits(schedule));
      if (!skip) {
        // Killed check-ins never settled the job, so a limit they reached applies here.
        const stopped = this.jobs.settle(scheduleId, { done: false, waiting: false });
        if (stopped) {
          this.tellJobOwner(schedule, stopped);
          return;
        }
        this.insertRun(scheduleId, occurrence, "timer");
      }
      try {
        const queued = this.sql`SELECT 1 FROM schedule_runs WHERE schedule_id = ${scheduleId}
          AND occurrence = ${occurrence} AND state = 'queued' AND attempts = 0`;
        if (queued.length && !(await this.enqueue(payload))) {
          throw new UpstreamError("Could not enqueue the scheduled occurrence");
        }
      } finally {
        // A late interval timer resumes from now rather than replaying the ones it missed.
        const after =
          schedule.rule.kind === "interval" || schedule.job
            ? Math.max(Date.now(), occurrence)
            : occurrence;
        const status = await this.armAfter(schedule, after);
        // A run that is still going settles the job itself.
        if (skip && status === "done" && !this.busy(scheduleId, occurrence))
          this.tellJobOwner(schedule, this.jobs.endUnrun(scheduleId));
      }
    });
  }

  /** Starts a job's check-in now. The run is stored first, so cleanup sends one that got lost. */
  private async runSoon(scheduleId: string) {
    let occurrence = eventOccurrence(Date.now());
    while (!this.insertRun(scheduleId, occurrence, "manual"))
      occurrence = eventOccurrence(occurrence + 1);
    await this.enqueue({ scheduleId, occurrence });
  }

  /** For a job that stopped outside a check-in, so its thread has nobody to post there. */
  private tellJobOwner({ creator }: ScheduleRecord, text: string | undefined) {
    if (text) this.services.background(this.notify(creator, text));
  }

  saveJob(request: JobSave) {
    return this.serialize(() => this.jobs.save(request));
  }

  /** Stores the owner's answer and starts the next check-in. */
  answerJob(request: JobAnswer) {
    return this.serialize(async () => {
      const id = this.jobs.answer(request);
      if (id) await this.runSoon(id);
      return id;
    });
  }

  endJobWait(request: JobWaitEnd) {
    return this.serialize(async () => {
      const timer = this.get(request.scheduleId)?.timerId;
      const notice = this.jobs.endWait(request);
      await this.dropTimer(request.scheduleId, timer);
      return notice;
    });
  }

  changeJob(change: JobChange) {
    return this.serialize(async () => {
      const result = this.jobs.change(change);
      const schedule = this.get(change.scheduleId);
      if (result !== "changed" || !schedule) return result;
      if (change.edit.kind === "rhythm" && schedule.status === "active")
        await this.replaceTimer(schedule, Date.now(), change.memberId);
      const { scheduleId: id, memberId: actor } = change;
      this.services.audit(schedule.orgId ?? undefined, actor, {
        kind: "schedule",
        action: "changed",
        id,
      });
      return result;
    });
  }

  /** Cancels a timer that a job no longer has because it stopped. */
  private async dropTimer(id: string, timer: string | null | undefined) {
    if (!timer || this.get(id)?.timerId === timer) return;
    try {
      await this.services.cancel(timer);
    } catch (error) {
      // The callback checks the stored timer ID, so a leftover timer starts nothing.
      this.services.logger.warn("schedule.job.timer_cancel_failed", { code: errorCode(error) });
    }
  }

  private insertRun(
    id: string,
    occurrence: number,
    trigger: ScheduleTrigger,
    payload?: string,
    deliveryId?: string,
  ) {
    return (
      this.sql`INSERT INTO schedule_runs
        (schedule_id, occurrence, state, attempts, updated_at, trigger, payload, github_delivery, owner)
      SELECT ${id}, ${occurrence}, 'queued', 0, ${Date.now()}, ${trigger}, ${payload ?? null},
        ${deliveryId ?? null}, creator FROM schedules WHERE id = ${id}
      ON CONFLICT DO NOTHING
      RETURNING schedule_id`.length > 0
    );
  }

  private async enqueue(payload: ScheduleOccurrence) {
    try {
      await this.services.enqueue({ ...payload, workspaceId: this.workspaceId, kind: "schedule" });
      return true;
    } catch {
      this.services.logger.error("schedule.enqueue.failed", {
        workspaceId: this.workspaceId,
        ...payload,
      });
      return false;
    }
  }

  async start(run: ScheduleOccurrence): Promise<StartResult> {
    const started = this.claim(run);
    if (started.kind === "skip") return started;
    const why = await this.ownerBlock(started.schedule.creator);
    if (!why) return started;
    const { scheduleId, occurrence } = run;
    const { attempt, trigger } = started;
    const notice = await this.serialize(async () => {
      const schedule = this.get(scheduleId);
      const changed = this.storage.transactionSync(() => {
        const [failed] = this
          .sql`UPDATE schedule_runs SET state = 'failed', updated_at = ${Date.now()},
          payload = NULL, failure_reason = ${`The schedule owner ${why}.`}
          WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence}
            AND state = 'running' AND attempts = ${attempt} RETURNING schedule_id`;
        if (!failed) return;
        this.recordHistory({ ...run, outcome: "failed" }, trigger);
        if (
          schedule?.creator !== started.schedule.creator ||
          schedule.status === "deleted" ||
          schedule.status === "paused"
        )
          return;
        if (schedule.status === "active") this.updateTimer(schedule, "paused", null, null);
        this.jobs.noteStop(scheduleId, `Its owner ${why}.`);
        return schedule.status === "active" ? { ...schedule, status: "paused" as const } : schedule;
      });
      if (changed && schedule?.status === "active" && schedule.timerId) {
        try {
          await this.services.cancel(schedule.timerId);
        } catch (error) {
          this.services.logger.warn("schedule.deactivation.cancel_failed", {
            code: errorCode(error),
          });
        }
      }
      return changed;
    });
    this.services.logger.info("schedule.owner_blocked", { scheduleId, occurrence, attempt });
    if (notice) await this.services.notifyAdmins(notice, why);
    return { kind: "skip" };
  }

  /** Why this member's schedules can't run now, if they can't. */
  private async ownerBlock(member: MemberId) {
    if (await this.services.deactivated(member)) return "is deactivated in Slack";
    if (!(await this.services.mayUse(member))) return "may no longer use Carl";
  }

  private claim({ scheduleId, occurrence }: ScheduleOccurrence): StartResult {
    const schedule = this.get(scheduleId);
    if (!schedule || schedule.status === "deleted" || schedule.status === "paused")
      return { kind: "skip" };
    const now = Date.now();
    // A run queued before a handover keeps its owner, unless someone else has since edited the
    // schedule. Then it runs as the current owner, never with another member's text.
    const rows = this.sql`UPDATE schedule_runs SET state = 'running',
      attempts = attempts + 1, updated_at = ${now},
      owner = CASE WHEN owner IS NOT NULL AND EXISTS (SELECT 1 FROM schedules
          WHERE id = ${scheduleId} AND edited_by IS NOT NULL AND edited_by <> schedule_runs.owner)
        THEN ${schedule.creator} ELSE owner END
      WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence} AND attempts < ${maxRunAttempts}
        AND (state = 'queued' OR (state = 'running' AND updated_at <= ${now - staleRunMs}))
      RETURNING attempts, anchor_ts AS anchorTs, trigger, payload, owner`;
    const row = rows[0];
    if (!row) return { kind: "skip" };
    const { attempts, anchorTs, trigger, payload, owner } = startRow.parse(row);
    const creator = owner ?? schedule.creator;
    const job = this.jobs.begin(scheduleId, occurrence, attempts === 1);
    return {
      kind: "run",
      schedule: { ...schedule, creator },
      attempt: attempts,
      anchorTs,
      trigger,
      payload,
      ...(job && { job }),
    };
  }

  recordAnchor({ scheduleId, occurrence, attempt, anchorTs }: ScheduleAnchor) {
    this.sql`UPDATE schedule_runs SET anchor_ts = ${anchorTs}, updated_at = ${Date.now()}
      WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence}
        AND state = 'running' AND attempts = ${attempt}`;
  }

  /**
   * Records a run's outcome. A terminal outcome adds a history row and drops the webhook payload
   * (ADR 0009); a retry records nothing.
   */
  async finish(
    request: ScheduleFinish | ScheduleApprovalFailure,
  ): Promise<{ state: string; paused: boolean; notice?: string | undefined }> {
    const { scheduleId, occurrence, outcome, pause } = request;
    const attempt = "attempt" in request ? request.attempt : null;
    const approvalOwner = "memberId" in request ? request.memberId : null;
    const messageTs = "messageTs" in request ? (request.messageTs ?? null) : null;
    const waiting = "waiting" in request && request.waiting;
    const state = outcome === "queued" && (attempt ?? 0) >= maxRunAttempts ? "failed" : outcome;
    const reason = request.unavailableConnectionId
      ? `Connection ${request.unavailableConnectionId} is unavailable. ${request.reason ?? ""}`.trimEnd()
      : (request.reason ?? null);
    let jobNotice: string | undefined;
    const finished = await this.serialize(async () => {
      const jobTimer = this.jobs.find(scheduleId)?.timerId;
      const finished = this.storage.transactionSync(() => {
        const [row] = this
          .sql`UPDATE schedule_runs SET state = ${state}, updated_at = ${Date.now()},
            unread_ts = CASE WHEN ${Number(Boolean(waiting))} = 1 AND ${state} = 'done'
              AND unread_epoch = (SELECT unread_epoch FROM schedules WHERE id = ${scheduleId}
                AND status = 'active' AND unread_notice <= 0) THEN ${messageTs} ELSE NULL END,
            payload = CASE WHEN ${state} = 'queued' THEN payload ELSE NULL END,
            failure_reason = ${reason}
          WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence}
            AND ((state = 'running' AND attempts = ${attempt}) OR
              (state = 'done' AND ${approvalOwner} IS NOT NULL AND (owner IS NULL OR owner = ${approvalOwner})))
          RETURNING trigger, anchor_ts AS anchorTs, owner`;
        if (!row || state === "queued") return;
        const { trigger, anchorTs, owner } = finishedRow.parse(row);
        const runOwner = owner ?? approvalOwner;
        const result = waiting && state === "done" ? "waiting" : state;
        if (approvalOwner) {
          this.sql`UPDATE schedule_history SET outcome = 'failed'
            WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence}
              AND trigger = ${trigger} AND outcome = 'waiting'`;
        } else this.recordHistory({ ...request, outcome: result }, trigger);
        if (result === "done" && trigger === "timer" && pause === undefined)
          this.unread.record(scheduleId, occurrence, messageTs);
        const schedule = this.get(scheduleId);
        // After a handover, an old run's outcome belongs to its owner, not to the schedule.
        const current =
          schedule === undefined || (runOwner ?? schedule.creator) === schedule.creator;
        if (state === "done" && current) {
          this.sql`UPDATE schedules SET failure_notified = 0 WHERE id = ${scheduleId}`;
          this.pendingFailureNotices.delete(scheduleId);
        }
        const failed = result === "failed" || result === "limited";
        const shouldPause =
          outcome === "limited" ||
          (pause !== undefined && !(schedule && editedAway(schedule, request)));
        if (!failed && !shouldPause) return;
        if (!schedule || schedule.status === "deleted") return;
        const paused =
          shouldPause &&
          current &&
          schedule.status !== "paused" &&
          !(
            schedule.status === "done" &&
            (pause === "model_unavailable" || schedule.endAt !== null)
          );
        if (paused) this.updateTimer(schedule, "paused", null, null);
        // A pause also counts as the notice for this streak.
        const notify =
          (paused || failed) &&
          pause !== "not_installed" &&
          (!current ||
            this.sql`UPDATE schedules SET failure_notified = 1
              WHERE id = ${scheduleId} AND (${Number(paused)} = 1 OR failure_notified = 0)
              RETURNING id`.length > 0);
        if (paused) this.jobs.noteStop(scheduleId, stopReason(request));
        return {
          schedule: { ...schedule, creator: runOwner ?? schedule.creator },
          paused,
          anchorTs,
          notify,
          current,
        };
      });
      // In the same turn as the run's own state, so a restart can't separate them.
      if (attempt !== null && state !== "queued")
        jobNotice = this.jobs.settle(scheduleId, {
          done: state === "done" && !waiting,
          waiting: Boolean(waiting),
        });
      if (jobNotice) await this.dropTimer(scheduleId, jobTimer);
      // A failed check-in may have no thread to post in, so its owner hears by DM.
      if (jobNotice && state === "failed") {
        const schedule = this.get(scheduleId);
        if (schedule) this.tellJobOwner(schedule, jobNotice);
        jobNotice = undefined;
      }
      if (!finished) return;
      if (finished.notify && finished.current) {
        if (finished.paused) this.pendingFailureNotices.delete(scheduleId);
        else this.pendingFailureNotices.set(scheduleId, occurrence);
      }
      if (finished.paused && finished.schedule.timerId) {
        try {
          await this.services.cancel(finished.schedule.timerId);
        } catch (error) {
          this.services.logger.warn("schedule.pause.cancel.failed", { code: errorCode(error) });
        }
      }
      return finished;
    });
    if (finished?.notify) {
      const notice = finished;
      try {
        await this.services.notify(request, notice.schedule, notice.paused, notice.anchorTs);
      } catch (error) {
        this.services.logger.warn("schedule.notice.failed", { code: errorCode(error) });
        // A slow send can fail after a later run has already claimed a new notice.
        if (!notice.paused && this.pendingFailureNotices.get(scheduleId) === occurrence)
          this.sql`UPDATE schedules SET failure_notified = 0 WHERE id = ${scheduleId}`;
      } finally {
        if (!notice.paused && this.pendingFailureNotices.get(scheduleId) === occurrence)
          this.pendingFailureNotices.delete(scheduleId);
      }
    }
    return { state, paused: finished?.paused ?? false, notice: jobNotice };
  }

  /** Adds one finished run to its schedule's history and keeps only the latest rows. */
  recordHistory(report: Omit<ScheduleTestReport, "workspaceId">, trigger: ScheduleTrigger) {
    const { scheduleId, occurrence, outcome, cost, permalink } = report;
    this.sql`INSERT INTO schedule_history
      (schedule_id, occurrence, trigger, outcome, cost_micro_usd, permalink, finished_at)
      VALUES (${scheduleId}, ${occurrence}, ${trigger}, ${outcome}, ${cost ?? 0},
        ${permalink ?? null}, ${Date.now()})`;
    this.sql`DELETE FROM schedule_history WHERE schedule_id = ${scheduleId} AND rowid NOT IN (
      SELECT rowid FROM schedule_history WHERE schedule_id = ${scheduleId}
      ORDER BY finished_at DESC, rowid DESC LIMIT ${keepHistory})`;
  }

  /** A visible schedule's latest runs, newest first, or undefined. Visibility matches `list`. */
  history({ scheduleId, ...scope }: ScheduleRunsRequest) {
    const schedule = this.list(scope).find(({ id }) => id === scheduleId);
    if (!schedule) return;
    const { tz, endAt, channelId, creator, connectionIds } = schedule;
    const privateDetails = channelId.startsWith("D") && creator !== scope.memberId;
    const runs = this.recentRuns(scheduleId);
    const [skips] = this.sql`SELECT trigger, SUM(count) AS count, MAX(last_at) AS lastAt
      FROM schedule_skips WHERE schedule_id = ${scheduleId} AND trigger = ${schedule.rule.kind}
        AND last_at > ${Date.now() - keepRunsMs}
      GROUP BY trigger`;
    return {
      tz,
      endAt,
      connectionIds: privateDetails ? [] : connectionIds,
      runs: privateDetails ? runs.map((run) => ({ ...run, reason: undefined })) : runs,
      skips: skips ? skipRow.parse(skips) : null,
    };
  }

  recentRuns(scheduleId: string) {
    return this
      .sql`SELECT h.occurrence, h.trigger, h.outcome, h.cost_micro_usd AS cost, h.permalink,
        r.failure_reason AS reason
      FROM schedule_history h LEFT JOIN schedule_runs r
        ON h.schedule_id = r.schedule_id AND h.occurrence = r.occurrence AND h.trigger = r.trigger
      WHERE h.schedule_id = ${scheduleId}
      ORDER BY h.finished_at DESC, h.rowid DESC LIMIT ${showHistory}`.map((row) =>
      scheduleHistoryRow.parse(row.reason === null ? { ...row, reason: undefined } : row),
    );
  }

  /** Replaces a schedule's notes. A deleted schedule keeps what it had. */
  saveNotes({ scheduleId, notes }: ScheduleNotes) {
    this.sql`UPDATE schedules SET notes = ${notes}, updated_at = ${Date.now()}
      WHERE id = ${scheduleId} AND status <> 'deleted'`;
  }

  cleanup(now: number) {
    return this.serialize(async () => {
      this.sql`DELETE FROM schedule_drafts WHERE expires_at <= ${now}`;
      this.sql`DELETE FROM schedule_runs WHERE updated_at <= ${now - keepRunsMs}`;
      this.sql`DELETE FROM schedule_history WHERE finished_at <= ${now - keepRunsMs}`;
      this.sql`DELETE FROM schedule_skips WHERE last_at <= ${now - keepRunsMs}`;
      this.sql`DELETE FROM schedule_slack_refusals WHERE refused_at <= ${now - keepRunsMs}`;
      // A one-off moves to done as soon as its timer fires, even if the queue send fails.
      const runs = this.sql`SELECT r.schedule_id AS scheduleId, r.occurrence FROM schedule_runs r
        JOIN schedules s ON s.id = r.schedule_id
        WHERE r.state = 'queued' AND r.attempts = 0
          AND r.updated_at BETWEEN ${now - recoverWithinMs} AND ${now - recoverAfterMs}
          AND s.status IN ('active', 'done')`;
      for (const run of runs) await this.enqueue(scheduleOccurrence.parse(run));
      // A rolled-back deployment drops these timers; arm them again after rolling forward.
      const stalled = this.sql`SELECT * FROM schedules WHERE status = 'active'
        AND (cadence IS NOT NULL OR job IS NOT NULL) AND (next_fire_at IS NULL OR next_fire_at < ${now - staleRunMs})`;
      for (const schedule of stalled.map(decode)) await this.armAfter(schedule, now);
    });
  }
}
