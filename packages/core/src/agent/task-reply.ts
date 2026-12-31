import { CarlError } from "../errors.js";
import type { TaskDependencies, TaskInput } from "./task.js";

const undeliveredAnswer =
  "I finished working on this. I couldn't confirm that the answer was delivered.";
const unfinishedRequest = "I couldn't finish this request.";
const checkChanges =
  "If you asked me to change something, check what went through before you ask again.";

async function postUndeliveredReplyNotice(
  task: TaskInput,
  deps: TaskDependencies,
  finished: boolean,
) {
  if (task.schedule || task.prompt !== undefined || task.signal?.aborted) return;
  // Slack may have accepted a post that timed out. An approval must not post another notice.
  deps.onReplyNoticeAttempted?.();

  const { ref, id } = task;
  try {
    await deps.chat.postMessage(
      ref,
      `${finished ? undeliveredAnswer : unfinishedRequest} ${checkChanges}`,
    );
  } catch (error) {
    deps.logger.warn("task.reply_notice.failed", {
      workspaceId: ref.workspaceId,
      taskId: id,
      code: error instanceof CarlError ? error.code : "upstream",
    });
    return;
  }
  deps.onReplyPosted?.();
}

export async function deliverTaskReply(
  task: TaskInput,
  deps: TaskDependencies,
  finished: boolean,
  post: () => Promise<void> | Promise<string>,
) {
  try {
    await post();
  } catch (error) {
    await postUndeliveredReplyNotice(task, deps, finished);
    throw error;
  }
  deps.onReplyPosted?.();
}

/** Ends an open reply with a failure message. The error that caused it stays the one to report. */
export async function failTaskReply(
  task: TaskInput,
  deps: TaskDependencies,
  fail: () => Promise<void>,
) {
  try {
    await deliverTaskReply(task, deps, false, fail);
    return true;
  } catch (error) {
    deps.logger.warn("task.failure_reply.failed", {
      workspaceId: task.ref.workspaceId,
      taskId: task.id,
      code: error instanceof CarlError ? error.code : "upstream",
    });
    return false;
  }
}

export async function clearTaskStatus({ ref, id }: TaskInput, { chat, logger }: TaskDependencies) {
  try {
    await chat.setStatus(ref, "");
  } catch (error) {
    logger.warn("task.status.clear_failed", {
      workspaceId: ref.workspaceId,
      taskId: id,
      code: error instanceof CarlError ? error.code : "upstream",
    });
  }
}
