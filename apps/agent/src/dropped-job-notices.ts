import { NotInstalledError } from "@carl/core";
import type { MemberRoleLookup, WorkspaceId } from "@carl/core";
import { getAgentByName } from "agents";
import { parseThreadAgentName } from "./job.js";
import type { ApprovalJob, HandoverJob, MessageJob } from "./job.js";
import { agentConfig, agentLogger, errorCode } from "./wiring/config.js";
import { slackPlatform } from "./wiring/slack.js";

export const unconfirmedApproval =
  "I couldn't confirm whether the action went through. Please check before trying again.";

async function postOnce(
  env: Env,
  fields: { workspaceId: WorkspaceId } & Record<string, string>,
  key: string,
  post: (chat: ReturnType<typeof slackPlatform>) => Promise<void>,
) {
  const { workspaceId } = fields;
  const logger = agentLogger();
  try {
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
    // Claim before calling Slack, since a lost response doesn't tell us whether Slack posted.
    if (!(await workspace.claimDropNotice(key, workspaceId))) return;
  } catch (error) {
    logger.warn("queue.drop_notice.claim_failed", { ...fields, code: errorCode(error) });
  }
  try {
    await post(slackPlatform(env, agentConfig(env), logger));
  } catch (error) {
    if (error instanceof NotInstalledError) return;
    logger.warn("queue.drop_notice.failed", { ...fields, code: errorCode(error) });
  }
}

export async function noticeDroppedMessage(env: Env, { eventId, message }: MessageJob) {
  const { workspaceId, channelId, threadTs, trigger, userId, messageTs } = message;
  if (trigger === "follow-up") return;
  const fields = { workspaceId, eventId, channelId, messageTs };
  const key = `message:${JSON.stringify([channelId, messageTs])}`;
  await postOnce(env, fields, key, async (chat) => {
    const ref = { workspaceId, channelId, threadTs };
    const notice =
      "I couldn't finish handling this message. If you asked me to take an action, check what went through before you send it again.";
    let role: MemberRoleLookup = "lookup_failed";
    try {
      role = await chat.memberRole(workspaceId, userId);
    } catch (error) {
      agentLogger().warn("queue.drop_notice.role_failed", { ...fields, code: errorCode(error) });
    }
    if (role === "lookup_failed") await chat.postEphemeral(ref, userId, notice);
    else if (role !== "ineligible") await chat.postMessage(ref, notice);
  });
}

async function approvalStillPending(env: Env, job: ApprovalJob) {
  try {
    const thread = await getAgentByName(env.THREAD_AGENT, job.thread);
    return await thread.approvalPending(job);
  } catch (error) {
    agentLogger().warn("queue.approval.status_failed", {
      workspaceId: job.workspaceId,
      approvalId: job.approvalId,
      code: errorCode(error),
    });
    return false;
  }
}

export async function noticeDroppedApproval(env: Env, job: ApprovalJob, deliveryId: string) {
  const { workspaceId, approvalId, cardChannel, memberId } = job;
  await postOnce(
    env,
    { workspaceId, approvalId, deliveryId },
    `approval:${deliveryId}`,
    async (chat) => {
      const pending = await approvalStillPending(env, job);
      const thread = parseThreadAgentName(job.thread);
      const threadTs =
        thread?.workspaceId === workspaceId && thread.channelId === cardChannel
          ? thread.threadTs
          : "";
      await chat.postEphemeral(
        { workspaceId, channelId: cardChannel, threadTs },
        memberId,
        pending
          ? "I couldn't record your decision. Please press the button again."
          : job.decision === "reject"
            ? "I couldn't confirm your rejection. Please check the card before trying again."
            : unconfirmedApproval,
      );
    },
  );
}

export async function noticeDroppedHandover(env: Env, job: HandoverJob, deliveryId: string) {
  const { workspaceId, scheduleId, offerId, memberId } = job;
  await postOnce(
    env,
    { workspaceId, scheduleId, offerId, deliveryId },
    `handover:${deliveryId}`,
    (chat) =>
      chat.postDirectMessage(
        workspaceId,
        memberId,
        "I couldn't confirm your handover decision. Please check the schedule and the offer before trying again.",
      ),
  );
}
