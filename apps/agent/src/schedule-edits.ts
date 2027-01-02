import { nextFire } from "@carl/core";
import type { Logger } from "@carl/core";
import type { ScheduleEditDraft, ScheduleOccurrence, ScheduleRecord } from "./schedule-records.js";
import { errorCode } from "./wiring/config.js";

/** Interval and watch rules use a separate column and timer callback for rollback compatibility. */
export function isCadence(
  rule: ScheduleRecord["rule"],
): rule is Extract<ScheduleRecord["rule"], { minutes: number }> {
  return rule.kind === "interval" || rule.kind === "watch";
}

export function encodeScheduleRule(rule: ScheduleRecord["rule"]) {
  const encoded = JSON.stringify(rule);
  return isCadence(rule)
    ? { rule: '{"kind":"webhook"}', cadence: encoded }
    : { rule: encoded, cadence: null };
}

export function encodeScheduleConnections(ids: ScheduleRecord["connectionIds"]) {
  const [first = null, second] = ids;
  return { legacyId: second === undefined ? first : null, connectionIds: JSON.stringify(ids) };
}

type ScheduleEdit = ScheduleEditDraft["edit"];
type TimeEdit = Extract<ScheduleEdit, { kind: "time" }>;

export function scheduleTimeTrigger(rule: ScheduleRecord["rule"]) {
  switch (rule.kind) {
    case "webhook":
      return "This schedule runs when its webhook receives a POST.";
    case "github":
      return "This schedule runs on matching GitHub events.";
    case "slack":
      return "This schedule runs on matching Slack messages.";
    case "watch":
      return "This schedule runs when the address it watches changes.";
  }
}

export function scheduleEditTiming(
  schedule: ScheduleRecord,
  rule: TimeEdit["rule"],
  now: number,
): { endAt: number | null; next: number } | { error: string } {
  const trigger = scheduleTimeTrigger(schedule.rule);
  if (trigger) return { error: trigger };
  const endAt = rule.kind === "once" ? null : schedule.endAt;
  const next = nextFire(rule, schedule.tz, now, endAt);
  if (next === undefined) {
    return {
      error:
        endAt === null
          ? "That time has passed. Choose a new time."
          : "The new timing has no run before the end date. Change or clear the end date first.",
    };
  }
  return { endAt, next };
}

interface EditTimers {
  arm(payload: ScheduleOccurrence, timer: "clock" | "cadence"): Promise<string>;
  cancel(id: string): Promise<boolean>;
  logger: Logger;
}

export async function applyScheduleEdit(
  storage: DurableObjectStorage,
  timers: EditTimers,
  schedule: ScheduleRecord,
  edit: ScheduleEdit,
) {
  const { id } = schedule;
  const now = Date.now();
  switch (edit.kind) {
    case "task": {
      const { legacyId, connectionIds } = encodeScheduleConnections(edit.connectionIds);
      storage.sql.exec(
        `UPDATE schedules SET prompt = ?, connection_id = ?, connection_ids = ?,
          updated_at = ? WHERE id = ?`,
        edit.prompt,
        legacyId,
        connectionIds,
        now,
        id,
      );
      return;
    }
    case "model":
      storage.sql.exec(
        "UPDATE schedules SET model = ?, updated_at = ? WHERE id = ?",
        edit.model === null ? null : JSON.stringify(edit.model),
        now,
        id,
      );
      return;
    case "time": {
      const timing = scheduleEditTiming(schedule, edit.rule, now);
      if ("error" in timing) return timing;
      const paused = schedule.status === "paused";
      const next = paused ? null : timing.next;
      const status = paused ? "paused" : "active";
      const { rule, cadence } = encodeScheduleRule(edit.rule);
      const timerId =
        next === null
          ? null
          : await timers.arm(
              { scheduleId: id, occurrence: next },
              cadence === null ? "clock" : "cadence",
            );
      // Keep the old timer live until the transaction commits the new rule and timer together.
      try {
        storage.transactionSync(() => {
          storage.sql.exec(
            `UPDATE schedules SET rule = ?, cadence = ?, status = ?, next_fire_at = ?,
              timer_id = ?, end_at = ?, updated_at = ? WHERE id = ?`,
            rule,
            cadence,
            status,
            next,
            timerId,
            timing.endAt,
            now,
            id,
          );
        });
      } catch (error) {
        if (timerId && timerId !== schedule.timerId) await cancelEditTimer(timers, timerId);
        throw error;
      }
      // The SDK can reuse a timer when the callback and occurrence are unchanged.
      if (schedule.timerId && schedule.timerId !== timerId)
        await cancelEditTimer(timers, schedule.timerId);
    }
  }
}

async function cancelEditTimer(timers: EditTimers, id: string) {
  try {
    await timers.cancel(id);
  } catch (error) {
    // The callback checks the committed timer ID before starting a run.
    timers.logger.warn("schedule.edit.timer_cancel_failed", { code: errorCode(error) });
  }
}
