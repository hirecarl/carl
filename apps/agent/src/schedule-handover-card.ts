import {
  ModelPriceUnavailableError,
  describeSchedule,
  estimateScheduledInput,
  formatLocal,
  formatScheduleEnd,
  formatUsd,
  microUsd,
  modelOptionValue,
} from "@carl/core";
import type { MemberId, ModelSpec } from "@carl/core";
import { quoteModelCost } from "@carl/metering";
import { escapeSlack } from "@carl/slack";
import { parseGitHubReference } from "@carl/github";
import type { ScheduleRecord } from "./schedule-records.js";

export function channelLink(channelId: string) {
  return `<#${channelId}>`;
}

export function slackScheduleDescription(rule: Extract<ScheduleRecord["rule"], { kind: "slack" }>) {
  return `On Slack message "${escapeSlack(rule.keyword)}" in ${channelLink(rule.channelId)}`;
}

export function handoverDetails(
  schedule: ScheduleRecord,
  member: MemberId,
  model: ModelSpec,
  maxOutputTokens: number,
  connections: readonly string[] = [],
) {
  let estimate = "A cost estimate is unavailable for this model.";
  try {
    const inputTokensEstimate = estimateScheduledInput(
      schedule.prompt,
      member,
      schedule.webhook || ["github", "slack", "webhook"].includes(schedule.rule.kind),
    );
    const cost = quoteModelCost(model, {
      inputTokensEstimate,
      maxOutputTokens,
    });
    estimate = `Estimated model cost per run is ${formatUsd(microUsd(Math.ceil(cost / 10_000) * 10_000))}.`;
  } catch (error) {
    if (!(error instanceof ModelPriceUnavailableError)) throw error;
  }
  const channel = `<#${schedule.channelId}>`;
  const destination = schedule.threadTs
    ? `<https://app.slack.com/archives/${encodeURIComponent(schedule.channelId)}/p${encodeURIComponent(schedule.threadTs.replace(".", ""))}|a thread in ${escapeSlack(schedule.channelId)}>`
    : channel;
  return [
    `You have an offer to take over schedule ${schedule.id}. It expires in seven days.`,
    `Posts in ${destination}.`,
    schedule.rule.kind === "slack"
      ? slackScheduleDescription(schedule.rule)
      : escapeSlack(describeSchedule(schedule.rule)),
    ...(schedule.webhook && schedule.rule.kind !== "webhook"
      ? ["Also runs when its webhook is called."]
      : []),
    `Time zone is ${escapeSlack(schedule.tz)}.`,
    ...(schedule.nextFireAt === null
      ? []
      : [`Next run is ${formatLocal(schedule.nextFireAt, schedule.tz)}.`]),
    ...(schedule.endAt === null ? [] : [`Ends ${formatScheduleEnd(schedule.endAt, schedule.tz)}.`]),
    `Model is ${schedule.model ? "" : "the workspace default, currently "}${escapeSlack(modelOptionValue(model))}.`,
    connections.length
      ? `Connections: ${connections.map(escapeSlack).join(", ")}.`
      : "No pinned connections.",
    estimate,
    ...(schedule.rule.kind !== "github" &&
    schedule.rule.kind !== "slack" &&
    parseGitHubReference(schedule.prompt)
      ? ["Coding runs also reserve sandbox time."]
      : []),
    ...(schedule.status === "paused" ? ["This schedule is paused."] : []),
    "Carl charges new runs to you after you accept.",
  ].join("\n");
}
