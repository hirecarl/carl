import { SLACK_ACK_BUDGET_MS } from "@carl/config";
import {
  UpstreamError,
  inboundMessage,
  memberId,
  parseSkillCommand,
  workspaceId,
} from "@carl/core";
import type { InboundMessage, ThreadRef } from "@carl/core";
import { parseGitHubReference } from "@carl/github";
import { channelObservation, slackScheduleMessage } from "@carl/slack";
import { z } from "zod";
import { apiJob } from "./public-api/contracts.js";
import { handoverDecision, scheduleRunKey } from "./schedule-records.js";

export const threadRef = z.object({
  workspaceId,
  channelId: z.string().min(1),
  threadTs: z.string().min(1),
});

export const approvalId = z.string().regex(/^[0-9a-f]{32}$/);

/** A click on an approval message's button, for the ThreadAgent that asked. */
export const approvalJob = z.object({
  kind: z.literal("approval"),
  workspaceId,
  thread: z.string().min(1).max(512),
  approvalId,
  decision: z.enum(["approve", "reject", "always"]),
  memberId,
  cardChannel: z.string().min(1),
  cardTs: z.string().min(1),
});
export type ApprovalJob = z.infer<typeof approvalJob>;

/** A press on an option button under one of Carl's questions, for the ThreadAgent that asked. */
export const answerJob = z.object({
  kind: z.literal("answer"),
  workspaceId,
  thread: z.string().min(1).max(512),
  questionId: z.string().regex(/^[0-9a-f]{32}$/),
  option: z.int().min(0).max(3),
  memberId,
});
export type AnswerJob = z.infer<typeof answerJob>;

export const messageJob = z
  .object({
    kind: z.literal("message").default("message"),
    eventId: z.string().min(1),
    retryNum: z.int().nonnegative(),
    message: inboundMessage,
  })
  .refine((job) => job.eventId === job.message.eventId, { path: ["eventId"] });

export type MessageJob = z.infer<typeof messageJob>;

export const scheduleJob = scheduleRunKey.extend({ kind: z.literal("schedule") });
export type ScheduleJob = z.infer<typeof scheduleJob>;
export const handoverJob = handoverDecision.extend({ kind: z.literal("handover") });
export type HandoverJob = z.infer<typeof handoverJob>;
export const queueJob = z.union([
  messageJob,
  scheduleJob,
  approvalJob,
  answerJob,
  slackScheduleMessage.extend({ kind: z.literal("slack_schedule") }),
  handoverJob,
  apiJob,
  channelObservation.extend({ kind: z.literal("knowledge"), retryNum: z.int().nonnegative() }),
]);

export type QueueJob = z.infer<typeof queueJob>;

/** Runs `run` before the acknowledgement deadline, reserving time for a retryable response. */
export async function withinAckBudget<Result>(
  run: () => Promise<Result>,
  startedAt: number,
  budgetMs = SLACK_ACK_BUDGET_MS - 200,
) {
  const remainingMs = budgetMs - (Date.now() - startedAt);
  if (remainingMs <= 0) throw new UpstreamError("Slack acknowledgement budget exceeded");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new UpstreamError("Slack acknowledgement timed out"));
      }, remainingMs);
    });
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function threadAgentName({ workspaceId, channelId, threadTs }: ThreadRef) {
  return [workspaceId, channelId, threadTs].map(encodeURIComponent).join(":");
}

export function parseThreadAgentName(name: string): ThreadRef | undefined {
  const [workspaceId, channelId, threadTs, ...rest] = name.split(":");
  if (!workspaceId || !channelId || !threadTs || rest.length) return;
  try {
    return threadRef.safeParse({
      workspaceId: decodeURIComponent(workspaceId),
      channelId: decodeURIComponent(channelId),
      threadTs: decodeURIComponent(threadTs),
    }).data;
  } catch {
    return undefined;
  }
}

export function scheduleThreadName(
  job: ScheduleJob,
  destination: { channelId: string; threadTs: string | null },
) {
  return threadAgentName({
    workspaceId: job.workspaceId,
    channelId: destination.channelId,
    threadTs: destination.threadTs ?? `schedule-${job.scheduleId}`,
  });
}

// A coding verb, so a bare GitHub link in conversation never starts a sandbox.
const codingIntent =
  /\b(fix|fixes|implement|investigate|debug|resolve|refactor|patch|review|(?:open|create|raise|submit|make|send)\s+(?:a\s+|the\s+)?(?:pr|pull request)|work on|look into|take a look at)\b/i;

/**
 * A GitHub link starts a coding task only when Carl is addressed directly (a mention or a DM) and
 * the text asks for coding work. Unmentioned follow-ups and plain links stay normal chat. A
 * scheduled prompt was approved by its creator, so it only needs the coding verb.
 */
export function startsCodingTask(task: {
  text: string;
  prompt?: string;
  trigger?: InboundMessage;
}) {
  const addressed =
    task.prompt !== undefined ||
    task.trigger?.trigger === "mention" ||
    task.trigger?.trigger === "direct";
  // A skill the member names is what runs, even when its request holds a GitHub link.
  if (parseSkillCommand(task.text)?.kind === "run") return false;
  return addressed && codingIntent.test(task.text);
}

/**
 * A message that will start a coding task. Hosted Carl sends these to their own queue, so long
 * container jobs never hold the consumers that chat replies need.
 */
export function isCodingMessage(message: InboundMessage): boolean {
  return (
    startsCodingTask({ text: message.text, trigger: message }) &&
    parseGitHubReference(message.text) !== undefined
  );
}
