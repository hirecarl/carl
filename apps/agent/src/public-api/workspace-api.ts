import { encodeBase64Url, memberId, orgId, taskId } from "@carl/core";
import type {
  AuditSetting,
  Logger,
  MemberId,
  MemberRoleLookup,
  OrgId,
  TaskId,
  ThreadRef,
  TokenCount,
  WorkspaceId,
} from "@carl/core";
import { escapeSlack } from "@carl/slack";
import { z } from "zod";
import { threadAgentName } from "../job.js";
import { shortId } from "../short-id.js";
import { shortSlackPrompt } from "../slack-text.js";
import { errorCode } from "../wiring/config.js";
import type { ActivityChange } from "../workspace-activity.js";
import { clearWorkspaceHistory } from "../workspace-history.js";
import { apiErrors, apiLimits, apiRequest, isUnfinished } from "./contracts.js";
import type {
  ApiAccessChange,
  ApiErrorCode,
  ApiJob,
  ApiRefusal,
  ApiResult,
  ApiTask,
  ApiTaskStatus,
  ApiTokenSummary,
} from "./contracts.js";

const minute = 60_000;
const hour = 60 * minute;
/** The longest a run or a lost queue job can take. Activity uses the same value. */
const staleAfter = 30 * minute;
/** An approval request lives 24 hours. One hour more, so its own expiry is recorded first. */
const waitingStaleAfter = 25 * hour;
const keptFor = 24 * hour;
const pollMs = 500;
const encoder = new TextEncoder();
const timestamp = z.int().nonnegative();

const tokenRow = z.object({
  id: z.string(),
  member_id: memberId,
  org_id: orgId.nullable(),
  name: z.string(),
  created_at: timestamp,
  expires_at: timestamp.nullable(),
  last_used_at: timestamp.nullable(),
});
type TokenRow = z.output<typeof tokenRow>;

const taskRow = z.object({
  id: taskId,
  token_id: z.string(),
  member_id: memberId,
  org_id: orgId.nullable(),
  status: z.enum([
    "queued",
    "running",
    "waiting",
    "done",
    "stopped",
    "limited",
    "failed",
    "expired",
  ]),
  channel_id: z.string(),
  thread_ts: z.string(),
  answer: z.string().nullable(),
  link: z.string().nullable(),
  request_hash: z.string(),
  created_at: timestamp,
  updated_at: timestamp,
});
type TaskRow = z.output<typeof taskRow>;

const outcomes: Partial<Record<ApiTaskStatus, ApiErrorCode>> = {
  waiting_for_approval: "approval_required",
  stopped: "task_stopped",
  limited: "limit_reached",
  failed: "task_failed",
  expired: "approval_expired",
};

interface ApiServices {
  readonly storage: DurableObjectStorage;
  readonly workspace: WorkspaceId;
  readonly logger: Logger;
  readonly audit: (org: OrgId | undefined, actor: MemberId, detail: AuditSetting) => void;
  readonly currentOrg: () => Promise<OrgId | undefined>;
  readonly role: (member: MemberId) => Promise<MemberRoleLookup>;
  /** Whether an admin's choice lets this member use Carl (ADR 0058). */
  readonly mayUse: (member: MemberId) => Promise<boolean>;
  /** Why no task may start now: Carl is paused, has no plan or has no key. */
  readonly refusal: () => Promise<ApiErrorCode | undefined>;
  /** Posts `text` in the member's DM and returns the thread it starts. */
  readonly openThread: (
    member: MemberId,
    text: string,
  ) => Promise<Pick<ThreadRef, "channelId" | "threadTs">>;
  readonly enqueue: (job: ApiJob) => Promise<void>;
  /** True when the task was waiting for an approval and no longer is. */
  readonly stop: (thread: ThreadRef, task: TaskId) => Promise<boolean>;
  /** Model tokens the task's settled calls used. */
  readonly tokens: (task: TaskId) => Promise<TokenCount | undefined>;
  readonly now?: () => number;
}

async function sha256(text: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return encodeBase64Url(digest);
}

const refused = (code: ApiErrorCode, retryAfterSeconds?: number): ApiRefusal => ({
  kind: "refused",
  code,
  ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
});

/** Access tokens and the tasks they start, for one Slack workspace (ADR 0055). */
export class WorkspaceApi {
  private readonly now: () => number;
  private readonly requests = new Map<string, { since: number; count: number }>();
  /** Members Slack lately confirmed as active full members, with when that answer runs out. */
  private readonly members = new Map<MemberId, number>();

  constructor(private readonly services: ApiServices) {
    this.now = services.now ?? Date.now;
    this.run(`CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY NOT NULL, hash TEXT NOT NULL UNIQUE, member_id TEXT NOT NULL,
      org_id TEXT, name TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER,
      last_used_at INTEGER
    )`);
    this.run(`CREATE TABLE IF NOT EXISTS api_tasks (
      id TEXT PRIMARY KEY NOT NULL, token_id TEXT NOT NULL, member_id TEXT NOT NULL, org_id TEXT,
      status TEXT NOT NULL, channel_id TEXT NOT NULL DEFAULT '', thread_ts TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL, answer TEXT, link TEXT, idempotency_key TEXT,
      request_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (token_id, idempotency_key)
    )`);
  }

  private run(query: string, ...values: (string | number | null)[]) {
    return this.services.storage.sql.exec(query, ...values).toArray();
  }

  private accessKey(org: OrgId | undefined) {
    return `api:on:${org ?? ""}`;
  }

  /** Off until an admin turns it on. */
  private enabled(org: OrgId | undefined) {
    return this.services.storage.kv.get<boolean>(this.accessKey(org)) === true;
  }

  // ---- Dashboard. Callers check that the member is a full member, and whether an admin. ----

  overview(member: MemberId, org: OrgId | undefined, admin: boolean) {
    const tokens = tokenRow.array().parse(
      this.run(
        `SELECT * FROM api_tokens WHERE org_id IS ? AND (? OR member_id = ?)
          ORDER BY created_at DESC, rowid DESC`,
        org ?? null,
        Number(admin),
        member,
      ),
    );
    return {
      enabled: this.enabled(org),
      tokens: tokens.map((row): ApiTokenSummary => ({
        id: row.id,
        name: row.name,
        memberId: row.member_id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        lastUsedAt: row.last_used_at,
      })),
    };
  }

  async change(member: MemberId, org: OrgId | undefined, admin: boolean, change: ApiAccessChange) {
    const { storage, audit, workspace } = this.services;
    if (change.kind === "access") {
      if (!admin) return { kind: "forbidden" } as const;
      const { enabled } = change;
      return storage.transactionSync(() => {
        if (this.enabled(org) === enabled) return { kind: "saved" } as const;
        storage.kv.put(this.accessKey(org), enabled);
        audit(org, member, { kind: "api_access", enabled });
        return { kind: "saved" } as const;
      });
    }
    if (change.kind === "revoke") {
      return storage.transactionSync(() => {
        const [row] = this.run(
          "DELETE FROM api_tokens WHERE id = ? AND org_id IS ? AND (? OR member_id = ?) RETURNING *",
          change.id,
          org ?? null,
          Number(admin),
          member,
        );
        if (!row) return { kind: "missing" } as const;
        const { id, member_id: owner } = tokenRow.parse(row);
        audit(org, member, { kind: "api_token", action: "revoked", id, memberId: owner });
        return { kind: "revoked" } as const;
      });
    }
    const { name, expiresInDays } = change;
    const secret = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const token = `carl_${workspace}_${secret}`;
    const hash = await sha256(token);
    return storage.transactionSync(() => {
      if (!this.enabled(org)) return { kind: "off" } as const;
      const owned = this.run(
        "SELECT id FROM api_tokens WHERE org_id IS ? AND member_id = ?",
        org ?? null,
        member,
      );
      if (owned.length >= apiLimits.tokensPerMember) return { kind: "full" } as const;
      const id = shortId();
      const now = this.now();
      this.run(
        `INSERT INTO api_tokens (id, hash, member_id, org_id, name, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        hash,
        member,
        org ?? null,
        name,
        now,
        expiresInDays === null ? null : now + expiresInDays * 24 * hour,
      );
      audit(org, member, { kind: "api_token", action: "created", id, memberId: member });
      return { kind: "created", token } as const;
    });
  }

  // ---- Requests with a token. ----

  async handle(raw: z.input<typeof apiRequest>): Promise<ApiResult> {
    const request = apiRequest.safeParse(raw);
    if (!request.success) return refused("invalid_request");
    const { token, call } = request.data;
    const caller = await this.authenticate(token);
    if ("code" in caller) return caller;
    switch (call.action) {
      case "check":
        return { kind: "ok" };
      case "start": {
        const started = await this.start(caller, call.prompt, call.idempotencyKey);
        return "code" in started ? started : this.read(caller, started.id, 0);
      }
      case "read":
        return this.read(caller, call.id, call.waitMs);
      case "stop":
        return this.stop(caller, call.id);
    }
  }

  private async authenticate(token: string): Promise<TokenRow | ApiRefusal> {
    const { currentOrg, mayUse, role } = this.services;
    const hash = await sha256(token);
    const org = await currentOrg();
    const [found] = this.run("SELECT * FROM api_tokens WHERE hash = ?", hash);
    const row = found && tokenRow.parse(found);
    const now = this.now();
    if (row?.org_id !== (org ?? null) || (row.expires_at !== null && row.expires_at <= now))
      return refused("invalid_token");
    const wait = this.tooMany(row.id, now);
    if (wait !== undefined) return refused("rate_limited", wait);
    if (!this.enabled(org)) return refused("access_off");
    if ((this.members.get(row.member_id) ?? 0) <= now) {
      const answer = await role(row.member_id);
      if (answer === "lookup_failed") return refused("unavailable");
      if (answer === "ineligible") return refused("not_a_member");
      this.members.set(row.member_id, now + minute);
    }
    if (!(await mayUse(row.member_id))) return refused("not_allowed");
    // Slack may have taken a moment to answer: the token may have been revoked in it.
    if (!this.run("SELECT id FROM api_tokens WHERE id = ?", row.id).length)
      return refused("invalid_token");
    if (row.last_used_at === null || row.last_used_at <= now - minute)
      this.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", now, row.id);
    return row;
  }

  /** Counts one request. The seconds to wait when the token or the workspace made too many. */
  private tooMany(id: string, now: number) {
    const { token, workspace } = apiLimits.requestsPerMinute;
    for (const [key, { since }] of this.requests)
      if (since <= now - minute) this.requests.delete(key);
    for (const [key, limit] of [
      [id, token],
      ["", workspace],
    ] as const) {
      const window = this.requests.get(key) ?? { since: now, count: 0 };
      if (window.count >= limit) return Math.ceil((window.since + minute - now) / 1_000);
      this.requests.set(key, { ...window, count: window.count + 1 });
    }
  }

  private async start(
    token: TokenRow,
    prompt: string,
    idempotencyKey?: string,
  ): Promise<{ readonly id: TaskId } | ApiRefusal> {
    const { enqueue, logger, openThread, refusal, storage, workspace } = this.services;
    const [requestHash, key] = await Promise.all([
      sha256(prompt),
      idempotencyKey === undefined ? null : sha256(idempotencyKey),
    ]);
    const id = taskId.parse(`task_${crypto.randomUUID().replaceAll("-", "")}`);
    // The row comes first, so a retry sent while this one is still starting finds it.
    const earlier = storage.transactionSync(() => {
      const now = this.now();
      const [same] =
        key === null
          ? []
          : this.run(
              "SELECT * FROM api_tasks WHERE token_id = ? AND idempotency_key = ?",
              token.id,
              key,
            );
      if (same) {
        const row = taskRow.parse(same);
        return row.request_hash === requestHash ? row : refused("idempotency_conflict");
      }
      const full = this.overTaskLimit(token.id, now);
      if (full) return full;
      this.run(
        `INSERT INTO api_tasks (id, token_id, member_id, org_id, status, prompt, idempotency_key,
          request_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
        id,
        token.id,
        token.member_id,
        token.org_id,
        prompt,
        key,
        requestHash,
        now,
        now,
      );
    });
    if (earlier) return earlier;

    let code: ApiErrorCode | undefined;
    try {
      code = await refusal();
      if (!code) {
        const text = `Request from your API token “${escapeSlack(token.name)}”: ${shortSlackPrompt(prompt)}`;
        const { channelId, threadTs } = await openThread(token.member_id, text);
        this.run(
          "UPDATE api_tasks SET channel_id = ?, thread_ts = ? WHERE id = ?",
          channelId,
          threadTs,
          id,
        );
        const thread = threadAgentName({ workspaceId: workspace, channelId, threadTs });
        await enqueue({ kind: "api", workspaceId: workspace, thread, taskId: id });
        logger.info("api.task.queued", { workspaceId: workspace, taskId: id });
        return { id };
      }
    } catch (error) {
      logger.error("api.task.start_failed", { workspaceId: workspace, code: errorCode(error) });
      code = "unavailable";
    }
    // Nothing started, so the same idempotency key may try again.
    this.run("DELETE FROM api_tasks WHERE id = ?", id);
    return refused(code);
  }

  private overTaskLimit(token: string, now: number): ApiRefusal | undefined {
    const counted = z.object({
      token: z.int(),
      workspace: z.int(),
      token_open: z.int(),
      workspace_open: z.int(),
    });
    const [row] = this.run(
      `SELECT count(*) FILTER (WHERE recent AND mine) AS token,
        count(*) FILTER (WHERE recent) AS workspace,
        count(*) FILTER (WHERE open AND mine) AS token_open,
        count(*) FILTER (WHERE open) AS workspace_open
      FROM (SELECT token_id = ? AS mine, created_at > ? AS recent,
        (status IN ('queued', 'running') AND updated_at > ?)
          OR (status = 'waiting' AND updated_at > ?) AS open FROM api_tasks)`,
      token,
      now - hour,
      now - staleAfter,
      now - waitingStaleAfter,
    );
    const counts = counted.parse(row);
    const { startsPerHour: starts, unfinished } = apiLimits;
    if (counts.token >= starts.token || counts.workspace >= starts.workspace)
      return refused("rate_limited", 5 * 60);
    if (counts.token_open >= unfinished.token || counts.workspace_open >= unfinished.workspace)
      return refused("too_many_tasks", 30);
  }

  /** A token sees only the tasks it started. */
  private find(token: TokenRow, id: string): TaskRow | undefined {
    const [row] = this.run(
      "SELECT * FROM api_tasks WHERE id = ? AND token_id = ? AND member_id = ?",
      id,
      token.id,
      token.member_id,
    );
    return row && taskRow.parse(row);
  }

  private async read(token: TokenRow, id: string, waitMs: number): Promise<ApiResult> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const row = this.find(token, id);
      if (!row) return refused("not_found");
      const task = this.view(row);
      if (!isUnfinished(task) || Date.now() >= deadline)
        return { kind: "task", task, ...(await this.usage(task)) };
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  private async usage(task: ApiTask) {
    const { logger, tokens, workspace } = this.services;
    if (task.status !== "completed") return {};
    try {
      return { usage: await tokens(taskId.parse(task.id)) };
    } catch (error) {
      logger.warn("api.usage.failed", { workspaceId: workspace, code: errorCode(error) });
      return {};
    }
  }

  private view(row: TaskRow): ApiTask {
    const age = this.now() - row.updated_at;
    const lost = (row.status === "queued" || row.status === "running") && age > staleAfter;
    const unanswered = row.status === "waiting" && age > waitingStaleAfter;
    const names = { waiting: "waiting_for_approval", done: "completed" } as const;
    const status: ApiTaskStatus = lost
      ? "failed"
      : unanswered
        ? "expired"
        : row.status === "waiting" || row.status === "done"
          ? names[row.status]
          : row.status;
    const code = outcomes[status];
    return {
      id: row.id,
      status,
      answer: row.answer,
      error: code ? { code, message: apiErrors[code][1] } : null,
      slack_url: row.link,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  private async stop(token: TokenRow, id: string): Promise<ApiResult> {
    const row = this.find(token, id);
    if (!row) return refused("not_found");
    const now = this.now();
    if (row.status === "queued") {
      // The thread claims a task before it runs, so one stopped here never starts.
      this.run(
        "UPDATE api_tasks SET status = 'stopped', prompt = '', updated_at = ? WHERE id = ? AND status = 'queued'",
        now,
        id,
      );
    } else if (row.status === "running" || row.status === "waiting") {
      const { channel_id: channelId, thread_ts: threadTs } = row;
      const thread = { workspaceId: this.services.workspace, channelId, threadTs };
      // True when an approval request was withdrawn. A running task reports its own end.
      if (await this.services.stop(thread, row.id))
        this.run(
          "UPDATE api_tasks SET status = 'stopped', updated_at = ? WHERE id = ? AND status IN ('waiting', 'expired')",
          now,
          id,
        );
    }
    return this.read(token, id, 0);
  }

  // ---- The thread that runs a task. ----

  /** Hands the request to its thread once, and forgets the text. */
  async claim({ taskId: id, thread }: Pick<ApiJob, "taskId" | "thread">) {
    const { currentOrg, storage, workspace } = this.services;
    const org = await currentOrg();
    return storage.transactionSync(() => {
      const [found] = this.run(
        "SELECT * FROM api_tasks WHERE id = ? AND org_id IS ? AND status = 'queued' AND updated_at > ?",
        id,
        org ?? null,
        this.now() - staleAfter,
      );
      if (!found) return;
      const { prompt } = z.object({ prompt: z.string() }).parse(found);
      const {
        channel_id: channelId,
        thread_ts: threadTs,
        member_id: member,
      } = taskRow.parse(found);
      const ref = { workspaceId: workspace, channelId, threadTs };
      if (threadAgentName(ref) !== thread) return;
      this.run(
        "UPDATE api_tasks SET status = 'running', prompt = '', updated_at = ? WHERE id = ?",
        this.now(),
        id,
      );
      return { ref, memberId: member, prompt };
    });
  }

  /** Follows a task through the events its activity entry gets, so both always agree. */
  record(change: ActivityChange) {
    const { taskId: id, memberId: member, event, at } = change;
    if (event === "start") return;
    const answer = event === "finish" ? (change.answer ?? null) : null;
    const status =
      event === "finish"
        ? // Without text for the caller, such as when Carl only said a connection is missing.
          change.status === "done" && answer === null
          ? "failed"
          : change.status
        : event === "waiting"
          ? "waiting"
          : event === "resume"
            ? "running"
            : "expired";
    const link = event === "waiting" || event === "finish" ? change.link : null;
    this.run(
      `UPDATE api_tasks SET status = ?, answer = ?, link = coalesce(?, link), updated_at = ?
      WHERE id = ? AND member_id = ? AND status IN ('running', 'waiting')`,
      status,
      answer,
      link,
      at,
      id,
      member,
    );
  }

  cleanup() {
    const now = this.now();
    this.run(
      "DELETE FROM api_tasks WHERE updated_at <= ? AND (status <> 'waiting' OR updated_at <= ?)",
      now - keptFor,
      now - waitingStaleAfter,
    );
  }

  clear(org: OrgId | undefined, reinstalledAt?: number) {
    const { storage } = this.services;
    const key = `api:cleared-at:${org ?? ""}`;
    clearWorkspaceHistory(storage, key, this.now(), reinstalledAt, (until) => {
      for (const table of ["api_tokens", "api_tasks"])
        this.run(`DELETE FROM ${table} WHERE org_id IS ? AND created_at <= ?`, org ?? null, until);
      if (reinstalledAt === undefined) storage.kv.delete(this.accessKey(org));
    });
  }
}
