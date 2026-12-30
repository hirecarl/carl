import { NotInstalledError, UpstreamError } from "@carl/core";
import type { Logger, MemberId, OrgId, ThreadRef, WorkspaceId } from "@carl/core";
import { slackErrorCode } from "@carl/slack";
import type { SlackChatPlatform } from "@carl/slack";
import type { Agent } from "agents";
import { z } from "zod";
import type { ScheduleRecord } from "./schedule-records.js";
import { shortSlackPrompt } from "./slack-text.js";

const runCount = 14;
const recentLimit = 48;
const lookupLimit = 5;
const minimumAge = 24 * 60 * 60_000;
const checkLifetime = 2 * minimumAge;
const maxSendAttempts = 3;
const runRow = z.object({
  occurrence: z.int(),
  channel_id: z.string(),
  message_ts: z.string().nullable(),
  thread_ts: z.string().nullable(),
  scanned_through: z.string().nullable(),
  seen: z.int(),
  checked: z.int(),
});
const noticeRow = z.object({ unread_epoch: z.int(), unread_notice: z.int() });
const idRow = z.object({ id: z.string() });
const columnRow = z.object({ name: z.string() });

type Run = z.infer<typeof runRow>;
type SignalPage = Awaited<ReturnType<SlackChatPlatform["readThreadSignals"]>>;

export interface UnreadServices {
  read(
    schedule: ScheduleRecord,
    ref: ThreadRef,
    oldest: string | undefined,
    inclusive: boolean,
  ): Promise<{
    botUserId: MemberId;
    botId?: string | undefined;
    page: SignalPage;
  }>;
  send(schedule: ScheduleRecord, text: string, beforePost: () => boolean): Promise<void>;
}

function thread(run: Run) {
  return run.thread_ts ?? run.message_ts;
}

function contactText({ id, prompt }: ScheduleRecord) {
  return `Do you want to keep schedule ${id} ("${shortSlackPrompt(prompt)}")? Nobody has replied or reacted to its last ${String(runCount)} runs. It will keep running. To stop it, send me \`schedule pause ${id}\` or \`schedule delete ${id}\`.`;
}

export class ScheduleUnread {
  private cleaning = false;

  constructor(
    private readonly sql: Agent<Env>["sql"],
    private readonly storage: DurableObjectStorage,
    private readonly workspaceId: WorkspaceId,
    private readonly get: (id: string) => ScheduleRecord | undefined,
    private readonly hasFollowers: (schedule: ScheduleRecord) => boolean,
    private readonly services: UnreadServices,
    private readonly logger: Logger,
  ) {
    sql`CREATE TABLE IF NOT EXISTS schedule_unread_runs (
      schedule_id TEXT NOT NULL, occurrence INTEGER NOT NULL, finished_at INTEGER NOT NULL,
      channel_id TEXT NOT NULL, message_ts TEXT, thread_ts TEXT,
      scanned_through TEXT, seen INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
      lookup_failed_at INTEGER,
      PRIMARY KEY (schedule_id, occurrence)
    )`;
    const scheduleColumns = columnRow.array().parse(sql`PRAGMA table_info(schedules)`);
    const runColumns = columnRow.array().parse(sql`PRAGMA table_info(schedule_runs)`);
    if (!scheduleColumns.some(({ name }) => name === "unread_epoch"))
      sql`ALTER TABLE schedules ADD COLUMN unread_epoch INTEGER NOT NULL DEFAULT 0`;
    if (!scheduleColumns.some(({ name }) => name === "unread_notice"))
      sql`ALTER TABLE schedules ADD COLUMN unread_notice INTEGER NOT NULL DEFAULT 0`;
    if (!runColumns.some(({ name }) => name === "unread_epoch"))
      sql`ALTER TABLE schedule_runs ADD COLUMN unread_epoch INTEGER`;
    if (!runColumns.some(({ name }) => name === "unread_ts"))
      sql`ALTER TABLE schedule_runs ADD COLUMN unread_ts TEXT`;
    // Copy the schedule's epoch on the first claim so old runs cannot cross a reset.
    sql`CREATE TRIGGER IF NOT EXISTS schedule_unread_claim
      AFTER UPDATE OF attempts ON schedule_runs
      WHEN OLD.attempts = 0 AND NEW.attempts = 1 AND NEW.trigger = 'timer'
      BEGIN UPDATE schedule_runs SET unread_epoch = (
        SELECT unread_epoch FROM schedules WHERE id = NEW.schedule_id AND status = 'active'
          AND (NEW.owner IS NULL OR creator = NEW.owner)
          AND unread_notice <= 0 AND json_extract(rule, '$.kind') = 'weekly'
      ) WHERE schedule_id = NEW.schedule_id AND occurrence = NEW.occurrence; END`;
    sql`CREATE TRIGGER IF NOT EXISTS schedule_unread_definition
      AFTER UPDATE OF creator, org_id, prompt, rule, tz, channel_id, thread_ts ON schedules
      WHEN OLD.creator IS NOT NEW.creator OR OLD.org_id IS NOT NEW.org_id
        OR OLD.prompt IS NOT NEW.prompt OR OLD.rule IS NOT NEW.rule OR OLD.tz IS NOT NEW.tz
        OR OLD.channel_id IS NOT NEW.channel_id OR OLD.thread_ts IS NOT NEW.thread_ts
      BEGIN
        DELETE FROM schedule_unread_runs WHERE schedule_id = NEW.id;
        UPDATE schedule_runs SET unread_ts = NULL WHERE schedule_id = NEW.id AND unread_ts IS NOT NULL;
        UPDATE schedules SET unread_epoch = unread_epoch + 1, unread_notice = 0 WHERE id = NEW.id;
      END`;
    sql`CREATE TRIGGER IF NOT EXISTS schedule_unread_stop
      AFTER UPDATE OF status ON schedules WHEN NEW.status <> 'active' AND OLD.status = 'active'
      BEGIN
        DELETE FROM schedule_unread_runs WHERE schedule_id = NEW.id;
        UPDATE schedule_runs SET unread_ts = NULL WHERE schedule_id = NEW.id AND unread_ts IS NOT NULL;
        UPDATE schedules SET unread_epoch = unread_epoch + 1 WHERE id = NEW.id;
      END`;
  }

  /** Called in the run's finish transaction. A null timestamp blocks a verdict for that window. */
  record(scheduleId: string, occurrence: number, messageTs?: string | null) {
    const now = Date.now();
    const inserted = this.sql`INSERT INTO schedule_unread_runs
      (schedule_id, occurrence, finished_at, channel_id, message_ts, thread_ts)
      SELECT s.id, r.occurrence, ${now}, s.channel_id,
        CASE WHEN s.thread_ts IS NULL THEN r.anchor_ts ELSE COALESCE(r.unread_ts, ${messageTs ?? null}) END,
        s.thread_ts
      FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id
      WHERE s.id = ${scheduleId} AND r.occurrence = ${occurrence}
        AND r.trigger = 'timer' AND r.unread_epoch = s.unread_epoch
        AND s.status = 'active' AND s.unread_notice <= 0
      ON CONFLICT DO NOTHING RETURNING occurrence`;
    if (!inserted.length) return;
    const cutoff = now - minimumAge;
    this.sql`DELETE FROM schedule_unread_runs WHERE schedule_id = ${scheduleId} AND occurrence IN (
      SELECT occurrence FROM (
        SELECT occurrence, finished_at > ${cutoff} AS recent,
          ROW_NUMBER() OVER (PARTITION BY finished_at > ${cutoff} ORDER BY occurrence DESC) AS rank
        FROM schedule_unread_runs WHERE schedule_id = ${scheduleId}
      ) WHERE rank > CASE WHEN recent THEN ${recentLimit} ELSE ${runCount} END
    )`;
  }

  completeApproval(
    scheduleId: string,
    occurrence: number,
    member: MemberId,
    org: OrgId | null,
    ts?: string,
  ) {
    const rows = this.sql`SELECT unread_epoch FROM schedule_runs
      WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence} AND state = 'done'
        AND unread_epoch IS NOT NULL AND owner = ${member} AND EXISTS (
          SELECT 1 FROM schedules WHERE id = ${scheduleId} AND org_id IS ${org}
        ) AND EXISTS (
          SELECT 1 FROM schedule_history WHERE schedule_id = ${scheduleId}
            AND occurrence = ${occurrence} AND trigger = 'timer' AND outcome = 'waiting'
        )`;
    if (!rows.length) return;
    this.record(scheduleId, occurrence, ts);
    this.sql`UPDATE schedule_runs SET unread_ts = NULL, unread_epoch = NULL
      WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence}`;
  }

  clear(org: OrgId | null, reinstalledAt: number | undefined) {
    const since = reinstalledAt ?? null;
    this.storage.transactionSync(() => {
      this.sql`DELETE FROM schedule_unread_runs WHERE schedule_id IN (
        SELECT id FROM schedules WHERE org_id IS ${org}
      ) AND (${since} IS NULL OR finished_at < ${since})`;
      this
        .sql`UPDATE schedule_runs SET unread_ts = NULL, unread_epoch = NULL WHERE unread_epoch IS NOT NULL
        AND schedule_id IN (SELECT id FROM schedules WHERE org_id IS ${org})
        AND (${since} IS NULL OR updated_at < ${since})`;
    });
  }

  private runs(id: string, cutoff: number) {
    return runRow.array().parse(this.sql`SELECT occurrence, channel_id, message_ts, thread_ts,
      scanned_through, seen, checked FROM schedule_unread_runs WHERE schedule_id = ${id}
      AND (finished_at > ${cutoff} OR occurrence IN (
        SELECT occurrence FROM schedule_unread_runs WHERE schedule_id = ${id}
          AND finished_at <= ${cutoff} ORDER BY occurrence DESC LIMIT ${runCount}
      ))
      ORDER BY occurrence DESC`);
  }

  private notice(id: string) {
    const [row] = this.sql`SELECT unread_epoch, unread_notice FROM schedules WHERE id = ${id}`;
    return row && noticeRow.parse(row);
  }

  private stillCurrent(schedule: ScheduleRecord, epoch: number, runs: Run[], now: number) {
    const current = this.get(schedule.id);
    if (
      current?.status !== "active" ||
      current.creator !== schedule.creator ||
      current.orgId !== schedule.orgId ||
      this.notice(schedule.id)?.unread_epoch !== epoch
    )
      return false;
    const live = this.runs(schedule.id, now - minimumAge);
    return (
      live.length === runs.length && live.every((run, i) => run.occurrence === runs[i]?.occurrence)
    );
  }

  private async inspect(
    schedule: ScheduleRecord,
    runs: Run[],
    run: Run,
    batch: Run[],
    epoch: number,
    now: number,
  ) {
    const threadTs = thread(run);
    if (!threadTs || !run.message_ts) throw new UpstreamError("Missing schedule post");
    const ref = { workspaceId: this.workspaceId, channelId: run.channel_id, threadTs };
    const oldest = run.scanned_through ?? (run.thread_ts === null ? undefined : run.message_ts);
    const inclusive = run.scanned_through === null;
    const { botUserId, botId, page } = await this.services.read(schedule, ref, oldest, inclusive);
    if (!this.stillCurrent(schedule, epoch, runs, now)) return false;
    this.sql`UPDATE schedule_unread_runs SET lookup_failed_at = NULL
      WHERE schedule_id = ${schedule.id} AND lookup_failed_at IS NOT NULL`;

    // Advance by message timestamp because Slack cursors can expire between hourly passes.
    const messages = page.messages.filter(
      ({ ts }) =>
        oldest === undefined ||
        (inclusive ? Number(ts) >= Number(oldest) : Number(ts) > Number(oldest)),
    );
    let engagement: number | undefined;
    for (const message of messages) {
      const human =
        message.ts !== threadTs &&
        message.user &&
        /^[UW]/.test(message.user) &&
        message.user !== botUserId &&
        !message.bot_id &&
        !message.app_id &&
        !message.subtype?.startsWith("bot_");
      // Slack always includes the authenticated reactor and can omit other users from the list.
      const ownPost =
        message.user === botUserId ||
        (botId !== undefined && message.bot_id === botId) ||
        message.ts === run.message_ts;
      const reaction =
        ownPost &&
        message.reactions?.some(
          ({ count, users }) =>
            count > Number(users.includes(botUserId)) || users.some((user) => user !== botUserId),
        );
      if (!human && !reaction) continue;
      const readRun =
        run.thread_ts === null
          ? run
          : runs.find(
              (candidate) =>
                candidate.channel_id === run.channel_id &&
                candidate.thread_ts === run.thread_ts &&
                candidate.message_ts !== null &&
                Number(candidate.message_ts) <= Number(message.ts),
            );
      if (readRun) engagement = Math.max(engagement ?? 0, readRun.occurrence);
    }
    if (engagement !== undefined) {
      this.forgetThrough(schedule.id, engagement);
      return false;
    }

    const more = page.has_more === true || Boolean(page.response_metadata?.next_cursor);
    const latest = messages.reduce<string | null>(
      (max, { ts }) => (max === null || Number(ts) > Number(max) ? ts : max),
      null,
    );
    const root = page.messages.find(({ ts }) => ts === threadTs);
    const timestamps = new Set(messages.map(({ ts }) => ts));
    const seen = batch.map((post) =>
      Number(
        (post.message_ts !== null && timestamps.has(post.message_ts)) ||
          (!inclusive && post.seen > 0),
      ),
    );
    if (
      (more && latest === null) ||
      (!more &&
        (seen.includes(0) ||
          (oldest === undefined &&
            root?.reply_count !== undefined &&
            root.reply_count >= messages.length)))
    ) {
      this.sql`UPDATE schedule_unread_runs SET scanned_through = NULL
        WHERE schedule_id = ${schedule.id} AND occurrence = ${run.occurrence}`;
      throw new UpstreamError("Incomplete schedule thread");
    }
    this.storage.transactionSync(() => {
      for (const [i, post] of batch.entries()) {
        post.scanned_through = more && post === run ? latest : null;
        post.seen = seen[i] ?? 0;
        if (!more || post === run) post.checked = more ? 0 : now;
        this.sql`UPDATE schedule_unread_runs SET scanned_through = ${post.scanned_through},
          seen = ${post.seen}, checked = ${post.checked}
          WHERE schedule_id = ${schedule.id} AND occurrence = ${post.occurrence}`;
      }
    });
    return true;
  }

  private forgetThrough(id: string, occurrence: number) {
    this.storage.transactionSync(() => {
      this
        .sql`DELETE FROM schedule_unread_runs WHERE schedule_id = ${id} AND occurrence <= ${occurrence}`;
      this.sql`UPDATE schedule_runs SET unread_ts = NULL, unread_epoch = NULL
        WHERE schedule_id = ${id} AND occurrence <= ${occurrence} AND unread_epoch IS NOT NULL`;
    });
  }

  private async ask(
    schedule: ScheduleRecord,
    runs: Run[],
    notice: z.infer<typeof noticeRow>,
    now: number,
  ) {
    const { id, creator, orgId } = schedule;
    const { unread_epoch: epoch, unread_notice: previous } = notice;
    const attempt = 1 - previous;
    const delivery = { claimed: false };
    const claim = () => {
      if (!this.stillCurrent(schedule, epoch, runs, now) || this.hasFollowers(schedule))
        return false;
      delivery.claimed =
        this.sql`UPDATE schedules SET unread_notice = ${attempt}
        WHERE id = ${id} AND unread_epoch = ${epoch} AND unread_notice = ${previous}
        RETURNING id`.length > 0;
      return delivery.claimed;
    };
    try {
      await this.services.send(schedule, contactText(schedule), claim);
    } catch (error) {
      const code = slackErrorCode(error);
      this.logger.warn("schedule.unread.dm_failed", {
        workspaceId: this.workspaceId,
        scheduleId: id,
        creator,
        orgId,
        code,
      });
      if (error instanceof NotInstalledError) {
        this.clear(orgId, undefined);
        return false;
      }
      // A lost or ambiguous post response can mean Slack already delivered the DM.
      const rejected = [
        "ratelimited",
        "rate_limited",
        "channel_not_found",
        "not_in_channel",
        "user_not_found",
        "cannot_dm_bot",
        "invalid_auth",
        "token_revoked",
        "account_inactive",
        "missing_scope",
        "restricted_action",
      ].includes(code);
      const retry = (!delivery.claimed || rejected) && attempt < maxSendAttempts;
      if (!delivery.claimed && !claim()) return false;
      if (retry) {
        this.sql`UPDATE schedules SET unread_notice = ${-attempt}
          WHERE id = ${id} AND unread_epoch = ${epoch} AND unread_notice = ${attempt}`;
        return false;
      }
      this.forgetAsked(id, epoch);
      return false;
    }
    if (delivery.claimed) this.forgetAsked(id, epoch);
    return true;
  }

  private forgetAsked(id: string, epoch: number) {
    this.sql`DELETE FROM schedule_unread_runs WHERE schedule_id = ${id} AND EXISTS (
      SELECT 1 FROM schedules WHERE id = ${id} AND unread_epoch = ${epoch} AND unread_notice > 0
    )`;
  }

  async cleanup(now: number) {
    if (this.cleaning) return;
    this.cleaning = true;
    try {
      // A restart after a delivery claim must not send again.
      this.sql`DELETE FROM schedule_unread_runs WHERE schedule_id IN (
        SELECT id FROM schedules WHERE unread_notice > 0
      )`;
      const candidates = this.sql`SELECT s.id FROM schedule_unread_runs r
        JOIN schedules s ON s.id = r.schedule_id
        WHERE s.status = 'active' AND s.unread_notice <= 0
        GROUP BY s.id HAVING SUM(r.finished_at <= ${now - minimumAge}) >= ${runCount}
        ORDER BY MAX(r.lookup_failed_at),
          SUM(r.checked >= ${now - checkLifetime} OR r.scanned_through IS NOT NULL) DESC,
          MAX(r.occurrence) DESC, s.id`;
      let lookups = 0;
      for (const row of candidates) {
        const { id } = idRow.parse(row);
        const schedule = this.get(id);
        const notice = this.notice(id);
        if (!schedule || !notice || notice.unread_notice > 0 || this.hasFollowers(schedule))
          continue;
        const runs = this.runs(id, now - minimumAge);
        const newest = runs[0];
        if (!newest || runs.some(({ message_ts }) => message_ts === null)) continue;
        const pending = runs.filter(({ checked }) => checked < now - checkLifetime);
        const shared = newest.thread_ts !== null;
        // One scan covers the shared thread from the oldest post needing a check.
        const oldest = shared
          ? pending.reduce<Run | undefined>(
              (first, run) =>
                !first || Number(run.message_ts) < Number(first.message_ts) ? run : first,
              undefined,
            )
          : undefined;
        // The final lookup covers the newest post, which may have picked up a reaction.
        if (!shared && pending.at(-1) !== newest) pending.push(newest);
        const checks = shared ? [oldest ?? newest] : pending;
        try {
          let current = true;
          for (const run of checks) {
            if (!current) break;
            const batch = shared
              ? runs.filter((post) => Number(post.message_ts) >= Number(run.message_ts))
              : [run];
            do {
              if (lookups >= lookupLimit) return;
              lookups++;
              current = await this.inspect(schedule, runs, run, batch, notice.unread_epoch, now);
            } while (current && run.scanned_through !== null);
          }
          if (current && !(await this.ask(schedule, runs, notice, now))) return;
        } catch (error) {
          const code = slackErrorCode(error);
          if (error instanceof NotInstalledError) this.clear(schedule.orgId, undefined);
          else if (
            code !== "ratelimited" &&
            code !== "rate_limited" &&
            this.stillCurrent(schedule, notice.unread_epoch, runs, now)
          ) {
            // Retry this schedule after the others next time so an inaccessible channel
            // cannot keep the rest of the workspace from being checked.
            this.sql`UPDATE schedule_unread_runs SET lookup_failed_at = ${now}
              WHERE schedule_id = ${id} AND occurrence = ${newest.occurrence}`;
          }
          this.logger.warn("schedule.unread.lookup_failed", {
            workspaceId: this.workspaceId,
            scheduleId: id,
            code,
          });
          return;
        }
      }
    } finally {
      this.cleaning = false;
    }
  }
}
