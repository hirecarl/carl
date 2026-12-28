import { microUsd, modelOptionValue, taskId } from "@carl/core";
import type { BillingGate, ReservationId, TaskId, ThreadRef } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import type { SlackChatPlatform } from "@carl/slack";
import type { ScheduleFinish, ScheduleRecord } from "./schedule-records.js";
import { agentLogger, errorCode } from "./wiring/config.js";

/**
 * Wraps a run's billing to add up what its task settled, for the run's history. Reservations and
 * settlements pass through unchanged. Spend after the task resumes from an approval is not counted.
 */
export function meterRun(billing: BillingGate, taskId: TaskId) {
  const reservations = new Set<ReservationId>();
  let settled = 0;
  const metered: BillingGate = {
    async reserve(request) {
      const reservation = await billing.reserve(request);
      if (request.taskId === taskId) reservations.add(reservation.id);
      return reservation;
    },
    async settle(id, actual) {
      await billing.settle(id, actual);
      if (reservations.delete(id)) settled += actual;
    },
    release: (id) => billing.release(id),
  };
  return { billing: metered, cost: () => microUsd(settled) };
}

/** A link to the thread a run posted in, or null when Slack can't give one. */
export async function threadLink(
  chat: Pick<SlackChatPlatform, "permalink">,
  ref: ThreadRef,
  taskId: TaskId,
) {
  try {
    return await chat.permalink(ref);
  } catch (error) {
    agentLogger().warn("schedule.permalink.failed", {
      workspaceId: ref.workspaceId,
      taskId,
      code: errorCode(error),
    });
    return null;
  }
}

export async function sendScheduleNotice(
  chat: Pick<SlackChatPlatform, "permalink" | "postDirectMessage">,
  report: Omit<ScheduleFinish, "attempt">,
  schedule: ScheduleRecord,
  paused: boolean,
  anchorTs: string | null,
) {
  const {
    workspaceId,
    scheduleId,
    occurrence,
    limitMessage,
    pause,
    reason,
    unavailableConnectionId,
  } = report;
  const { creator, channelId, model, connectionIds } = schedule;
  const resume = `\`@carl schedule resume ${scheduleId}\``;
  let message = `Scheduled task ${scheduleId} failed: an internal error.`;
  if (report.outcome === "limited") {
    const title = paused
      ? `Paused schedule ${scheduleId}`
      : `Stopped a run of schedule ${scheduleId}`;
    message = `${title}: ${limitMessage ?? "A spend limit was reached."}`;
    if (paused) message += `\nOnce the limit is resolved, run ${resume}.`;
  } else if (pause === "model_unavailable" || pause === "connection_unavailable") {
    const connection =
      unavailableConnectionId ?? (connectionIds.length === 1 ? connectionIds[0] : undefined);
    const unavailable =
      pause === "model_unavailable" && model
        ? `model \`${modelOptionValue(model)}\``
        : connection
          ? `connection \`${connection}\``
          : "connection";
    const title = paused
      ? `Paused schedule ${scheduleId}`
      : `Carl skipped a run of schedule ${scheduleId}`;
    message = `${title} because its ${unavailable} is unavailable.`;
    if (pause === "connection_unavailable" && reason) message += ` ${escapeSlack(reason)}`;
    if (paused) message += `\nOnce access is restored, run ${resume}.`;
  }
  const permalink =
    report.permalink === undefined && anchorTs
      ? await threadLink(
          chat,
          { workspaceId, channelId, threadTs: anchorTs },
          taskId.parse(`schedule:${scheduleId}:${String(occurrence)}`),
        )
      : report.permalink;
  if (permalink) message += `\n<${permalink}|View run>`;
  message += `\nRun \`@carl schedule runs ${scheduleId}\` to see its history.`;
  await chat.postDirectMessage(workspaceId, creator, message);
}
