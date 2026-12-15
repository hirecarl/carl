import { memberId, orgId, taskId, workspaceId } from "@carl/core";
import type { MemberId, OrgId } from "@carl/core";
import type { Agent } from "agents";
import { z } from "zod";

const day = 86_400_000;
const retention = 30 * day;
// Coding tasks budget up to 12 minutes.
const staleAfter = 30 * 60_000;
const memberLimit = 200;
const pageLimit = 50;
const timestamp = z.int().nonnegative();
const kind = z.enum(["message", "schedule", "test"]);
const terminal = z.enum(["done", "stopped", "limited", "failed"]);
const status = z.enum(["running", "waiting", ...terminal.options, "expired"]);
const link = z.string().startsWith("https://").nullable();

export const activityScope = z.object({ workspaceId, memberId, orgId: orgId.optional() });
const event = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("start"),
    kind,
    scheduleId: z.string().nullable(),
    channelId: z.string().min(1),
  }),
  z.object({ event: z.literal("resume") }),
  z.object({
    event: z.literal("waiting"),
    tool: z.string(),
    connection: z.string().nullable(),
    link,
  }),
  z.object({ event: z.literal("finish"), status: terminal, link }),
  z.object({ event: z.literal("expire") }),
]);
export const activityChange = activityScope.extend({ taskId, at: timestamp }).and(event);
export type ActivityChange = z.infer<typeof activityChange>;
export type ActivityEvent = z.infer<typeof event>;

const row = z.object({
  taskId,
  kind,
  scheduleId: z.string().nullable(),
  channelId: z.string(),
  link,
  status,
  tool: z.string().nullable(),
  connection: z.string().nullable(),
  startedAt: timestamp,
  updatedAt: timestamp,
});

const clearedKey = (org: OrgId | undefined) => `activity:cleared-at:${org ?? ""}`;

export class WorkspaceActivity {
  constructor(
    private readonly sql: Agent<Env>["sql"],
    private readonly storage: DurableObjectStorage,
    private readonly now: () => number = Date.now,
  ) {
    sql`CREATE TABLE IF NOT EXISTS activity (
      task_id TEXT PRIMARY KEY NOT NULL,
      member_id TEXT NOT NULL,
      org_id TEXT,
      kind TEXT NOT NULL,
      schedule_id TEXT,
      channel_id TEXT NOT NULL,
      link TEXT,
      status TEXT NOT NULL,
      tool TEXT,
      connection TEXT,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`;
    sql`CREATE INDEX IF NOT EXISTS activity_member ON activity (member_id, started_at DESC)`;
    sql`CREATE INDEX IF NOT EXISTS activity_age ON activity (started_at)`;
  }

  record(change: ActivityChange) {
    if (change.event === "start") {
      this.start(change);
      return;
    }
    const { event, taskId, memberId, orgId, at } = change;
    const previous = event === "resume" || event === "expire" ? "waiting" : "running";
    const next =
      event === "finish"
        ? change.status
        : event === "resume"
          ? "running"
          : event === "expire"
            ? "expired"
            : "waiting";
    const link = event === "waiting" || event === "finish" ? change.link : null;
    const tool = event === "waiting" ? change.tool : null;
    const connection = event === "waiting" ? change.connection : null;
    this.sql`UPDATE activity SET status = ${next}, updated_at = ${at},
      link = CASE WHEN ${event} = 'expire' THEN link ELSE ${link} END,
      tool = ${tool}, connection = ${connection}
      WHERE task_id = ${taskId} AND member_id = ${memberId} AND org_id IS ${orgId ?? null}
        AND status = ${previous} AND updated_at <= ${at}`;
  }

  private start({
    taskId,
    memberId,
    orgId,
    kind,
    scheduleId,
    channelId,
    at,
  }: Extract<ActivityChange, { event: "start" }>) {
    const clearedAt = this.storage.kv.get<number>(clearedKey(orgId));
    if ((clearedAt !== undefined && at <= clearedAt) || at <= this.now() - retention) return;
    this.storage.transactionSync(() => {
      this.sql`INSERT INTO activity
        (task_id, member_id, org_id, kind, schedule_id, channel_id, status, started_at, updated_at)
        VALUES (${taskId}, ${memberId}, ${orgId ?? null}, ${kind}, ${scheduleId}, ${channelId}, 'running', ${at}, ${at})
        ON CONFLICT (task_id) DO UPDATE SET updated_at = excluded.updated_at
        WHERE activity.status = 'running' AND activity.updated_at < excluded.updated_at
          AND activity.member_id = excluded.member_id AND activity.org_id IS excluded.org_id`;
      this.sql`DELETE FROM activity WHERE task_id IN (
        SELECT task_id FROM activity WHERE member_id = ${memberId}
        ORDER BY (status = 'waiting') DESC, started_at DESC, rowid DESC LIMIT -1 OFFSET ${memberLimit}
      )`;
    });
  }

  list(member: MemberId, org: OrgId | undefined) {
    const now = this.now();
    const rows = this.sql`SELECT task_id AS taskId, kind, schedule_id AS scheduleId,
      channel_id AS channelId, link,
      CASE WHEN status = 'running' AND updated_at < ${now - staleAfter}
        THEN 'failed' ELSE status END AS status,
      tool, connection, started_at AS startedAt, updated_at AS updatedAt
      FROM activity WHERE member_id = ${member} AND org_id IS ${org ?? null}
        AND started_at > ${now - retention}
      ORDER BY (activity.status = 'waiting') DESC, started_at DESC, rowid DESC LIMIT ${pageLimit}`;
    return row
      .array()
      .parse(rows)
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  cleanup() {
    this.sql`DELETE FROM activity WHERE started_at <= ${this.now() - retention}`;
  }

  /**
   * Deletes a removed install's tasks, and refuses late writes about them. A wipe can be retried
   * after the workspace reinstalls, so tasks started since `reinstalledAt` stay.
   */
  clear(org: OrgId | undefined, reinstalledAt?: number) {
    const until = reinstalledAt === undefined ? this.now() : reinstalledAt - 1;
    this.storage.transactionSync(() => {
      this.storage.kv.put(clearedKey(org), until);
      this.sql`DELETE FROM activity WHERE org_id IS ${org ?? null} AND started_at <= ${until}`;
    });
  }
}
