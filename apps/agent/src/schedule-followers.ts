import { memberId } from "@carl/core";
import type { Logger, MemberId } from "@carl/core";
import type { Agent } from "agents";
import { z } from "zod";
import type {
  ScheduleFollowChange,
  ScheduleFollower,
  ScheduleFollowerDelivery,
  ScheduleRecord,
} from "./schedule-records.js";
import { errorCode } from "./wiring/config.js";

const followerLimit = 20;
const followerRow = z.object({ member_id: memberId, subscription: z.uuid() });
const countRow = z.object({ followers: z.int() });
const idRow = z.object({ schedule_id: z.string() });
const missing = "I couldn't find that schedule.";

interface FollowerAccess {
  send(text: string, format: "slack" | undefined): Promise<void>;
}

export interface FollowerServices {
  connectionError(schedule: ScheduleRecord): string | undefined;
  /** Returns null for denied access. Throws if the check cannot complete. */
  check(schedule: ScheduleRecord, member: MemberId): Promise<FollowerAccess | null>;
}

/** Subscriptions belong to a workspace and the schedule's installed org. */
export class ScheduleFollowers {
  constructor(
    private readonly sql: Agent<Env>["sql"],
    private readonly get: (id: string) => ScheduleRecord | undefined,
    private readonly services: FollowerServices,
    private readonly logger: Logger,
  ) {
    sql`CREATE TABLE IF NOT EXISTS schedule_followers (
      schedule_id TEXT NOT NULL, org_id TEXT, member_id TEXT NOT NULL, subscription TEXT NOT NULL,
      PRIMARY KEY (schedule_id, member_id)
    )`;
  }

  private available({ scheduleId, orgId }: Pick<ScheduleFollowChange, "scheduleId" | "orgId">) {
    const schedule = this.get(scheduleId);
    if (schedule?.orgId === (orgId ?? null) && schedule.status !== "deleted") return schedule;
  }

  private current(schedule: ScheduleRecord) {
    const current = this.available({ scheduleId: schedule.id, orgId: schedule.orgId ?? undefined });
    return (
      current?.channelId === schedule.channelId &&
      JSON.stringify(current.connectionIds) === JSON.stringify(schedule.connectionIds)
    );
  }

  count({ id, orgId }: ScheduleRecord) {
    return countRow.parse(
      this.sql`SELECT COUNT(*) AS followers FROM schedule_followers
      WHERE schedule_id = ${id} AND org_id IS ${orgId}`[0],
    ).followers;
  }

  list({ orgId, memberId }: ScheduleFollower) {
    const rows = this.sql`SELECT f.schedule_id FROM schedule_followers f
      JOIN schedules s ON s.id = f.schedule_id AND s.org_id IS f.org_id
      WHERE f.org_id IS ${orgId ?? null} AND f.member_id = ${memberId} AND s.status <> 'deleted'
      ORDER BY f.schedule_id`;
    return rows.map((row) => idRow.parse(row).schedule_id);
  }

  async change(request: ScheduleFollowChange) {
    const { scheduleId: id, orgId, memberId, action } = request;
    if (action === "unfollow") {
      this.sql`DELETE FROM schedule_followers
        WHERE schedule_id = ${id} AND org_id IS ${orgId ?? null} AND member_id = ${memberId}`;
      return `You no longer follow schedule ${id}.`;
    }
    const schedule = this.available(request);
    if (!schedule) return missing;
    const access = await this.check(schedule, memberId);
    if (!access || !this.current(schedule)) return missing;
    if (typeof access === "string") return access;
    const existing = this.sql`SELECT 1 FROM schedule_followers
      WHERE schedule_id = ${id} AND org_id IS ${schedule.orgId} AND member_id = ${memberId}`;
    if (!existing.length) {
      if (this.count(schedule) >= followerLimit)
        return `Schedule ${id} already has ${String(followerLimit)} followers.`;
      this.sql`INSERT INTO schedule_followers (schedule_id, org_id, member_id, subscription)
        VALUES (${id}, ${schedule.orgId}, ${memberId}, ${crypto.randomUUID()})`;
    }
    return `Following schedule ${id}. Carl will DM you its run results.`;
  }

  removeSchedule({ id, orgId }: ScheduleRecord) {
    this.sql`DELETE FROM schedule_followers WHERE schedule_id = ${id} AND org_id IS ${orgId}`;
  }

  async refresh(schedule: ScheduleRecord) {
    await this.forEachEligible(schedule);
  }

  async deliver(request: ScheduleFollowerDelivery) {
    const schedule = this.available(request);
    if (schedule?.channelId !== request.channelId) return;
    const { scheduleId, occurrence, attempt, text, format } = request;
    // Claim before Slack calls. A lost response or worker restart must never resend the result.
    const claimed = this.sql`UPDATE schedule_runs SET followers_dispatched = 1
      WHERE schedule_id = ${scheduleId} AND occurrence = ${occurrence} AND state = 'done'
        AND (${attempt ?? null} IS NULL OR attempts = ${attempt ?? null})
        AND followers_dispatched = 0 RETURNING schedule_id`;
    if (!claimed.length) return;
    const header = `Result from schedule ${scheduleId}. To stop these DMs, send me \`schedule unfollow ${scheduleId}\`.`;
    await this.forEachEligible(schedule, (access) => access.send(`${header}\n\n${text}`, format));
  }

  private async check(schedule: ScheduleRecord, member: MemberId) {
    try {
      const access = await this.services.check(schedule, member);
      return access && (this.services.connectionError(schedule) ?? access);
    } catch (error) {
      this.logger.warn("schedule.follow.access_failed", {
        scheduleId: schedule.id,
        code: errorCode(error),
      });
      return undefined;
    }
  }

  private async forEachEligible(
    schedule: ScheduleRecord,
    send?: (access: FollowerAccess) => Promise<void>,
  ) {
    const { id, orgId } = schedule;
    const rows = this.sql`SELECT member_id, subscription FROM schedule_followers
      WHERE schedule_id = ${id} AND org_id IS ${orgId}`;
    for (const row of rows) {
      if (!this.current(schedule)) return;
      const { member_id: member, subscription } = followerRow.parse(row);
      const access = await this.check(schedule, member);
      if (!this.current(schedule)) return;
      if (access === undefined) continue;
      if (access === null || typeof access === "string") {
        this.sql`DELETE FROM schedule_followers
          WHERE schedule_id = ${id} AND org_id IS ${orgId} AND subscription = ${subscription}`;
        continue;
      }
      if (
        !send ||
        !this.sql`SELECT 1 FROM schedule_followers
          WHERE schedule_id = ${id} AND org_id IS ${orgId} AND subscription = ${subscription}`
          .length
      )
        continue;
      try {
        await send(access);
      } catch (error) {
        this.logger.warn("schedule.follow.dm_failed", { scheduleId: id, code: errorCode(error) });
      }
    }
  }
}
