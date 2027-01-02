import { microUsd, modelOptionValue, taskId } from "@carl/core";
import type { BillingGate, ReservationId, TaskId, ThreadRef } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import type { SlackChatPlatform } from "@carl/slack";
import type { ScheduleFinish, ScheduleRecord } from "./schedule-records.js";
import { agentLogger, errorCode } from "./wiring/config.js";

function scheduleRunsHint(scheduleId: string) {
  return `Run \`@carl schedule runs ${scheduleId}\` to see its history.`;
}

export function scheduleCapNotice(scheduleId: string, trigger: "github" | "slack", limit: number) {
  const event = trigger === "github" ? "GitHub event" : "Slack message";
  return `Schedule ${scheduleId} reached its limit of ${String(limit)} runs an hour. Carl skipped a ${event} and will skip more until older runs are an hour old. Carl won't run skipped events later.\n${scheduleRunsHint(scheduleId)}`;
}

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
/** The thread a Slack permalink points into, as its root message's timestamp. */
export function permalinkThread(link: string) {
  const url = URL.parse(link);
  const root = url?.searchParams.get("thread_ts");
  if (root) return root;
  const digits = /\/p(\d+)(\d{6})$/.exec(url?.pathname ?? "");
  return digits ? `${digits[1] ?? ""}.${digits[2] ?? ""}` : undefined;
}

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
  const { creator, channelId, model, connectionIds, job } = schedule;
  const kind = job ? "job" : "schedule";
  const resume = `\`@carl ${kind} resume ${scheduleId}\``;
  let message = job
    ? `A check-in of job ${scheduleId} failed: an internal error.`
    : `Scheduled task ${scheduleId} failed: an internal error.`;
  if (report.outcome === "limited") {
    const title = paused
      ? `Paused ${kind} ${scheduleId}`
      : `Stopped a run of ${kind} ${scheduleId}`;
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
      ? `Paused ${kind} ${scheduleId}`
      : `Carl skipped a run of ${kind} ${scheduleId}`;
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
  message += `\n${scheduleRunsHint(scheduleId)}`;
  await chat.postDirectMessage(workspaceId, creator, message);
}
