import { getAgentByName } from "agents";
import {
  noticeDroppedApproval,
  noticeDroppedHandover,
  noticeDroppedMessage,
} from "./dropped-job-notices.js";
import { queueJob, scheduleThreadName, threadAgentName } from "./job.js";
import type { AnswerJob, ApprovalJob, ScheduleJob } from "./job.js";
import type { ApiJob } from "./public-api/contracts.js";
import { agentLogger, errorCode } from "./wiring/config.js";

const maxRunAttempts = 3;

/** Decisions are idempotent, so a failed delivery is retried. */
async function decideApproval(job: ApprovalJob, delivery: Message, env: Env) {
  try {
    const thread = await getAgentByName(env.THREAD_AGENT, job.thread);
    await thread.decideApproval(job);
    delivery.ack();
  } catch (error) {
    agentLogger().error("queue.approval.failed", {
      workspaceId: job.workspaceId,
      approvalId: job.approvalId,
      code: errorCode(error),
    });
    if (delivery.attempts < maxRunAttempts) delivery.retry();
    else {
      delivery.ack();
      await noticeDroppedApproval(env, job, delivery.id);
    }
  }
}

/** The thread answers each question once, so a second delivery does nothing. */
async function answerQuestion(job: AnswerJob, delivery: Message, env: Env) {
  try {
    const thread = await getAgentByName(env.THREAD_AGENT, job.thread);
    await thread.answerQuestion(job);
    delivery.ack();
  } catch (error) {
    const { workspaceId } = job;
    agentLogger().error("queue.answer.failed", { workspaceId, code: errorCode(error) });
    if (delivery.attempts < maxRunAttempts) delivery.retry();
    else delivery.ack();
  }
}

async function runSchedule(job: ScheduleJob, delivery: Message, env: Env) {
  try {
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, job.workspaceId);
    const destination = await workspace.scheduleDestination(job);
    if (destination) {
      const thread = await getAgentByName(env.THREAD_AGENT, scheduleThreadName(job, destination));
      await thread.runSchedule(job, delivery.attempts >= maxRunAttempts);
    }
    delivery.ack();
  } catch (error) {
    agentLogger().error("queue.schedule.failed", {
      workspaceId: job.workspaceId,
      scheduleId: job.scheduleId,
      occurrence: job.occurrence,
      code: errorCode(error),
    });
    delivery.retry();
  }
}

/** The workspace hands a request out once, so a second delivery can't run it twice. */
async function runApiTask(job: ApiJob, delivery: Message, env: Env) {
  try {
    const thread = await getAgentByName(env.THREAD_AGENT, job.thread);
    await thread.runApiTask(job);
    delivery.ack();
  } catch (error) {
    const { workspaceId, taskId } = job;
    agentLogger().error("queue.api.failed", { workspaceId, taskId, code: errorCode(error) });
    delivery.retry();
  }
}

async function processJob(delivery: Message, env: Env): Promise<void> {
  const logger = agentLogger();
  const job = queueJob.safeParse(delivery.body);
  if (!job.success) {
    logger.warn("queue.job.invalid", { deliveryId: delivery.id, code: "validation" });
    delivery.ack();
    return;
  }
  if (job.data.kind === "schedule") return runSchedule(job.data, delivery, env);
  if (job.data.kind === "api") return runApiTask(job.data, delivery, env);
  if (job.data.kind === "approval") return decideApproval(job.data, delivery, env);
  if (job.data.kind === "answer") return answerQuestion(job.data, delivery, env);

  if (job.data.kind === "handover") {
    const { workspaceId, scheduleId } = job.data;
    try {
      const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
      await workspace.decideScheduleHandover(job.data);
      delivery.ack();
    } catch (error) {
      logger.error("queue.handover.failed", { workspaceId, scheduleId, code: errorCode(error) });
      if (delivery.attempts < maxRunAttempts) delivery.retry();
      else {
        delivery.ack();
        await noticeDroppedHandover(env, job.data, delivery.id);
      }
    }
    return;
  }

  const canRetry = delivery.attempts < maxRunAttempts;
  // These jobs can carry Slack text. Acknowledge the final delivery before calling an agent.
  if (!canRetry) delivery.ack();
  if (job.data.kind === "knowledge" || job.data.kind === "slack_schedule") {
    const { workspaceId, eventId } = job.data;
    try {
      const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
      if (job.data.kind === "knowledge") await workspace.observeKnowledge(job.data);
      else {
        const result = await workspace.acceptScheduleSlackMessage(job.data);
        if (result === "retry" && canRetry) {
          delivery.retry();
          return;
        }
      }
      if (canRetry) delivery.ack();
    } catch (error) {
      logger.error(
        job.data.kind === "knowledge" ? "knowledge.ingest.failed" : "schedule.slack.failed",
        { workspaceId, eventId, code: errorCode(error) },
      );
      if (canRetry) delivery.retry();
    }
    return;
  }

  const { eventId, message, retryNum } = job.data;
  const { workspaceId } = message;
  const fields = { eventId, workspaceId, retryNum };
  logger.info("queue.job.received", fields);

  let claimed: boolean;
  try {
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
    const sentAt = Number(message.messageTs) * 1_000;
    const { attempts, id: deliveryId } = delivery;
    claimed = await workspace.claimEvent(eventId, workspaceId, { deliveryId, attempts, sentAt });
  } catch (error) {
    logger.error("queue.claim.failed", { ...fields, code: errorCode(error) });
    if (canRetry) delivery.retry();
    else await noticeDroppedMessage(env, job.data);
    return;
  }

  let needsNotice = false;
  try {
    if (claimed) {
      const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(message));
      needsNotice = (await thread.run(job.data)) === "failed-before-reply";
    } else {
      logger.info("event.duplicate", fields);
    }
  } catch (error) {
    logger.error("queue.run.failed", { ...fields, code: errorCode(error) });
    // Free the claim before retrying so the next delivery can run.
    if (canRetry) {
      try {
        const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
        await workspace.releaseEvent(eventId, workspaceId, delivery.id);
        delivery.retry();
        return;
      } catch (releaseError) {
        logger.error("queue.release.failed", { ...fields, code: errorCode(releaseError) });
      }
    }
    needsNotice = true;
  }
  if (canRetry) delivery.ack();
  if (needsNotice) await noticeDroppedMessage(env, job.data);
}

export async function handleQueue(batch: MessageBatch, env: Env): Promise<void> {
  await Promise.all(batch.messages.map((message) => processJob(message, env)));
}
