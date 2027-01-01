import type { OrgId, TaskId, TaskInput, TaskOutcome, ThreadRef } from "@carl/core";
import { isApiTask } from "./public-api/contracts.js";
import { threadLink } from "./schedule-report.js";
import { agentLogger, errorCode } from "./wiring/config.js";
import type { wireThread } from "./wiring/thread.js";
import type { ActivityChange, ActivityEvent } from "./workspace-activity.js";

type Wiring = Awaited<ReturnType<typeof wireThread>>;
type ActivityTask = Pick<TaskInput, "id" | "ref" | "memberId">;
type Start = Extract<ActivityEvent, { event: "start" | "resume" }>;

export function taskLink(chat: Wiring["chat"], ref: ThreadRef, id: TaskId) {
  let link: ReturnType<typeof threadLink> | undefined;
  return () => (link ??= threadLink(chat, ref, id));
}

export class ThreadActivity {
  private readonly writes = new Map<TaskId, Promise<void>>();

  constructor(private readonly ctx: DurableObjectState) {}

  /** Waits for the writes already on their way. */
  async settled() {
    await Promise.all(this.writes.values());
  }

  record(
    { id, ref, memberId }: ActivityTask,
    wiring: Pick<Wiring, "workspace">,
    orgId: OrgId | undefined,
    event: ActivityEvent,
    permalink?: () => Promise<string | null>,
  ) {
    const change: ActivityChange = {
      ...event,
      workspaceId: ref.workspaceId,
      orgId,
      memberId,
      taskId: id,
      at: Date.now(),
    };
    // Keep one task's writes in order even if Slack is slow to return a permalink.
    const write = (this.writes.get(id) ?? Promise.resolve())
      .then(async () => {
        if (change.event === "waiting" || change.event === "finish") {
          const link = await permalink?.();
          change.link = link?.startsWith("https://") ? link : null;
        }
        await (await wiring.workspace()).recordActivity(change);
      })
      .catch((error: unknown) => {
        agentLogger().warn("activity.failed", { taskId: id, code: errorCode(error) });
      })
      .finally(() => {
        if (this.writes.get(id) === write) this.writes.delete(id);
      });
    this.writes.set(id, write);
    this.ctx.waitUntil(write);
  }

  /** Records a task that failed before it had a thread to link to. */
  recordFailure(task: ActivityTask, wiring: Wiring, start: Start) {
    this.record(task, wiring, wiring.orgId, start);
    this.record(task, wiring, wiring.orgId, { event: "finish", status: "failed", link: null });
  }

  async track(
    task: ActivityTask,
    wiring: Wiring,
    start: Start,
    stopped: () => boolean,
    work: () => Promise<TaskOutcome>,
    permalink = taskLink(wiring.chat, task.ref, task.id),
  ) {
    this.record(task, wiring, wiring.orgId, start);
    let status: Extract<ActivityEvent, { event: "finish" }>["status"] | undefined = "failed";
    let answer: string | undefined;
    try {
      const result = await work();
      if (isApiTask(task.id) && result.outcome === "done") answer = result.publicReply;
      status =
        result.outcome === "waiting"
          ? undefined
          : result.outcome === "limit"
            ? "limited"
            : result.outcome;
      return result;
    } finally {
      if (status) {
        this.record(
          task,
          wiring,
          wiring.orgId,
          {
            event: "finish",
            status: stopped() ? "stopped" : status,
            link: null,
            ...(answer && { answer }),
          },
          permalink,
        );
      }
    }
  }
}
