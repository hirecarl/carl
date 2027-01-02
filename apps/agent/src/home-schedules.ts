import { describeSchedule, formatLocal } from "@carl/core";
import type { MemberId, OrgId, WorkspaceId } from "@carl/core";
import { MAX_HOME_SCHEDULES } from "@carl/slack";
import type { SchedulesHome } from "@carl/slack";
import type { WorkspaceSchedules } from "./workspace-schedules.js";

const order = { active: 0, paused: 1, done: 2 };

/** The member's own schedules for App Home, running ones first, soonest first. */
export function homeSchedules(
  store: Pick<WorkspaceSchedules, "list" | "recentRuns">,
  workspaceId: WorkspaceId,
  orgId: OrgId | undefined,
  memberId: MemberId,
): SchedulesHome {
  // Without a channel and not as an admin, the list holds only what this member created.
  const own = store
    .list({ workspaceId, orgId, memberId, isAdmin: false })
    .flatMap((schedule) =>
      schedule.status === "deleted" ? [] : [{ ...schedule, status: schedule.status }],
    )
    .sort(
      (a, b) =>
        order[a.status] - order[b.status] ||
        (a.nextFireAt ?? Infinity) - (b.nextFireAt ?? Infinity),
    );
  return {
    total: own.length,
    items: own.slice(0, MAX_HOME_SCHEDULES).map(({ id, prompt, rule, tz, status, nextFireAt }) => ({
      id,
      prompt,
      schedule: describeSchedule(rule),
      status,
      next: nextFireAt === null ? undefined : formatLocal(nextFireAt, tz),
      last: store.recentRuns(id)[0]?.outcome,
    })),
  };
}
