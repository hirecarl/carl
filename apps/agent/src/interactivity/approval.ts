import { APPROVAL_ACTIONS } from "@carl/slack";
import { z } from "zod";
import { approvalId, approvalJob, withinAckBudget } from "../job.js";
import { errorCode } from "../wiring/config.js";
import { readField } from "./payloads.js";
import { acknowledged } from "./types.js";
import type { InteractionRoute } from "./types.js";

const buttonValue = z
  .string()
  .transform((text): unknown => JSON.parse(text))
  .pipe(z.object({ thread: z.string().min(1).max(512), id: approvalId }));
const container = z.object({ channel_id: z.string(), message_ts: z.string() });

/**
 * Approve and Reject on an approval message. Slack needs a response within three seconds, so the
 * click is queued and the ThreadAgent that asked decides it: it checks who clicked, and only the
 * first valid click counts.
 * source: https://docs.slack.dev/interactivity/handling-user-interaction
 */
export const approvalRoute: InteractionRoute = {
  prefix: APPROVAL_ACTIONS.prefix,
  async handle(payload, context) {
    if (payload.type !== "block_actions") return acknowledged();
    const [action] = payload.actions;
    const decision =
      action?.action_id === APPROVAL_ACTIONS.approve
        ? "approve"
        : action?.action_id === APPROVAL_ACTIONS.reject
          ? "reject"
          : action?.action_id === APPROVAL_ACTIONS.always
            ? "always"
            : undefined;
    if (!decision) return acknowledged();
    const value = readField(buttonValue, action?.value);
    const card = readField(container, payload.container);
    const workspaceId = payload.team.id;
    // The thread agent's name starts with its workspace, so a click can't reach another one.
    const [segment] = value.thread.split(":");
    readField(z.literal(encodeURIComponent(workspaceId)), segment);
    const job = approvalJob.parse({
      kind: "approval",
      workspaceId,
      thread: value.thread,
      approvalId: value.id,
      decision,
      memberId: payload.user.id,
      cardChannel: card.channel_id,
      cardTs: card.message_ts,
    });
    const fields = { workspaceId, approvalId: job.approvalId };
    try {
      await withinAckBudget(() => context.env.CARL_JOBS.send(job), context.startedAt);
    } catch (error) {
      context.logger.error("slack.approval.enqueue_failed", { ...fields, code: errorCode(error) });
      throw error;
    }
    context.logger.info("slack.approval.accepted", {
      ...fields,
      ack_ms: Date.now() - context.startedAt,
    });
    return acknowledged();
  },
};
