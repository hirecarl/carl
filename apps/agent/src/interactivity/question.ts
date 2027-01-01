import { QUESTION_ACTIONS } from "@carl/slack";
import { z } from "zod";
import { answerJob } from "../job.js";
import { buttonJson, readField, threadName } from "./payloads.js";
import { acknowledged, queuePress } from "./types.js";
import type { InteractionRoute } from "./types.js";

const buttonValue = buttonJson.pipe(
  z.object({ thread: threadName, id: z.string().regex(/^[0-9a-f]{32}$/) }),
);

/**
 * An option button under one of Carl's questions. Like an approval click it is queued, and the
 * ThreadAgent that asked checks who pressed it and that the question is still open.
 */
export const questionRoute: InteractionRoute = {
  prefix: QUESTION_ACTIONS.prefix,
  async handle(payload, context) {
    if (payload.type !== "block_actions") return acknowledged();
    const [action] = payload.actions;
    const value = readField(buttonValue, action?.value);
    const workspaceId = payload.team.id;
    // The thread agent's name starts with its workspace, so a press can't reach another one.
    const [segment] = value.thread.split(":");
    readField(z.literal(encodeURIComponent(workspaceId)), segment);
    const job = readField(answerJob, {
      kind: "answer",
      workspaceId,
      thread: value.thread,
      questionId: value.id,
      option: Number(action?.action_id.slice(QUESTION_ACTIONS.prefix.length)),
      memberId: payload.user.id,
    });
    await queuePress(context, job, "slack.question.enqueue_failed");
    return acknowledged();
  },
};
