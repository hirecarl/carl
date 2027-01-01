import { formatScheduleEnd, formatUsd, jobLimits, nextFire, scheduleNotesLimit } from "@carl/core";
import type { MemberId, MicroUsd } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import type { Agent } from "agents";
import { z } from "zod";
import type {
  JobAnswer,
  JobChange,
  JobSave,
  JobState,
  JobWait,
  JobWaitEnd,
} from "./job-records.js";
import type { DraftSchedule, ScheduleRecord } from "./schedule-records.js";

export type Job = ScheduleRecord & { readonly job: JobState };

const countRow = z.object({ member: z.int(), workspace: z.int() });
/** Lets a request's own expiry run first. */
const waitMarginMs = 60 * 60_000;

/** A new job's state, from the draft its member confirmed. */
export function newJobState({ job, rule }: DraftSchedule): JobState | null {
  if (!job || rule.kind === "webhook" || rule.kind === "github") return null;
  if (rule.kind === "slack" || rule.kind === "watch") return null;
  const open = { question: null, answer: null, waiting: null, finished: false, stopped: null };
  return { ...job, rule, idle: 0, ...open };
}

interface JobHost {
  get(id: string): ScheduleRecord | undefined;
  /** Sets the status without a next run. The caller cancels the timer. */
  setStatus(schedule: ScheduleRecord, status: "paused" | "done"): void;
  /** What the job has settled and holds right now. */
  spent(owner: MemberId, id: string): MicroUsd;
}

/** The state of jobs between check-ins. Every method is synchronous, so none can interleave. */
export class ScheduleJobs {
  constructor(
    private readonly sql: Agent<Env>["sql"],
    private readonly host: JobHost,
  ) {}

  /** Why this member can't have one more job. */
  refusal(owner: MemberId) {
    const { member, workspace } = countRow.parse(
      this.sql`SELECT COUNT(*) AS workspace, COALESCE(SUM(creator = ${owner}), 0) AS member
        FROM schedules WHERE job IS NOT NULL AND status IN ('active', 'paused')`[0],
    );
    if (member >= jobLimits.perMember)
      return `You already have ${String(member)} open jobs, which is the most one member can have. End one first.`;
    if (workspace >= jobLimits.perWorkspace)
      return `This workspace already has ${String(workspace)} open jobs, which is the most it can have. End one first.`;
  }

  find(id: string): Job | undefined {
    const schedule = this.host.get(id);
    return schedule?.job ? { ...schedule, job: schedule.job } : undefined;
  }

  private write(id: string, job: JobState) {
    this.sql`UPDATE schedules SET job = ${JSON.stringify(job)}, updated_at = ${Date.now()}
      WHERE id = ${id}`;
  }

  /** The job waits for its owner, so timers start no check-in. */
  waits({ job }: Pick<ScheduleRecord, "job">) {
    if (!job) return false;
    return asks(job) || (job.waiting !== null && job.waiting.until > Date.now());
  }

  /**
   * What a check-in starts with. Counting it as idle now, and not when it ends, also counts one
   * that was killed.
   */
  begin(id: string, occurrence: number, firstAttempt: boolean) {
    const schedule = this.find(id);
    if (!schedule) return;
    const { job, rule, tz, endAt, creator } = schedule;
    if (firstAttempt) this.write(id, { ...job, idle: job.idle + 1 });
    return {
      budget: this.budget(schedule, this.host.spent(creator, id)),
      last: nextFire(rule, tz, Math.max(Date.now(), occurrence), endAt) === undefined,
    };
  }

  /** The job as its thread and the `job` command read it. */
  view(id: string) {
    const schedule = this.find(id);
    if (!schedule) return;
    const { status, job, notes, creator } = schedule;
    return {
      status,
      job,
      notes,
      waits: this.waits(schedule),
      budget: this.budget(schedule, this.host.spent(creator, id)),
    };
  }

  /** The job's cap, once what it settled and holds is over it. */
  overCap(taskId: string) {
    const schedule = this.find(/^schedule:([a-z2-7]{6}):\d+$/.exec(taskId)?.[1] ?? "");
    if (!schedule) return;
    const { id, creator, job } = schedule;
    return this.host.spent(creator, id) > job.cap ? job.cap : undefined;
  }

  private budget({ job }: Job, spent: MicroUsd) {
    return `${formatUsd(spent)} of the ${formatUsd(job.cap)} cap`;
  }

  /** Saves what a check-in reports. Returns what the model hears. */
  save({ scheduleId: id, change }: JobSave) {
    const schedule = this.find(id);
    if (!schedule || schedule.status === "deleted") return "This job has ended.";
    const { job } = schedule;
    const { plan = job.plan, notes, question, finished } = change;
    const moved = plan.map(({ status }) => status).join() !== statuses(job);
    this.write(id, {
      ...job,
      plan,
      ...(moved && { idle: 0 }),
      ...(question !== undefined && { question, answer: null }),
      ...(finished !== undefined && { finished }),
    });
    if (notes !== undefined)
      this.sql`UPDATE schedules SET notes = ${notes.slice(0, scheduleNotesLimit)} WHERE id = ${id}`;
    if (finished) return "Saved. The job ends after this check-in.";
    return question === undefined
      ? "Saved for the next check-in."
      : "Saved. Carl posts your question after this reply and waits for the answer.";
  }

  wait({ scheduleId: id, occurrence, until }: JobWait) {
    const schedule = this.find(id);
    if (schedule)
      this.write(id, {
        ...schedule.job,
        waiting: { occurrence, until: until + waitMarginMs },
      });
  }

  /**
   * Settles the job after a check-in, or after the approval it waited for. Returns what the job's
   * thread should hear. The schedule's own rules already ran, so a paused or deleted one is left.
   */
  settle(id: string, { done, waiting }: { done: boolean; waiting: boolean }) {
    const schedule = this.find(id);
    if (!schedule) return;
    let { job } = schedule;
    if (!waiting) job = { ...job, waiting: null };
    // A failed check-in may not have used the answer, so the next one gets it too.
    if (done && job.answer !== null) job = { ...job, question: null, answer: null };
    this.write(id, job);
    if (waiting || schedule.status === "paused" || schedule.status === "deleted") return;
    if (job.finished)
      return this.stop(schedule, job, "done", "Carl reported that the goal is met.");
    if (schedule.status === "done") return this.stop(schedule, job, "done", ended(schedule));
    if (asks(job))
      return `<@${schedule.creator}> Job \`${id}\` needs your answer: ${escapeSlack(job.question ?? "")}\nReply in the job's thread. There are no check-ins until you do.`;
    if (job.idle >= jobLimits.idleRuns)
      return this.stop(
        schedule,
        job,
        "paused",
        `The last ${String(job.idle)} check-ins made no progress on the plan.`,
      );
  }

  /** Ends the wait for an approval. Undefined when the job isn't waiting for this check-in. */
  endWait({ scheduleId: id, occurrence, done, limit }: JobWaitEnd) {
    const schedule = this.find(id);
    if (schedule?.job.waiting?.occurrence !== occurrence) return;
    const job = { ...schedule.job, waiting: null, ...(done && { idle: 0 }) };
    this.write(id, job);
    return limit && schedule.status === "active"
      ? this.stop(schedule, job, "paused", limit)
      : this.settle(id, { done, waiting: false });
  }

  /** A timer fired after the end date's last run, or while nothing could run. */
  endUnrun(id: string) {
    const schedule = this.find(id);
    return schedule && this.stop(schedule, schedule.job, "done", ended(schedule));
  }

  noteStop(id: string, why: string) {
    const schedule = this.find(id);
    if (schedule) this.write(id, { ...schedule.job, stopped: why });
  }

  private stop(schedule: Job, job: JobState, status: "paused" | "done", why: string) {
    const { id, creator } = schedule;
    this.host.setStatus(schedule, status);
    this.write(id, { ...job, stopped: why });
    const spent = `It spent ${this.budget(schedule, this.host.spent(creator, id))}.`;
    return status === "done"
      ? `Job \`${id}\` ended. ${why} ${spent}`
      : `Paused job \`${id}\`. ${why} ${spent}\nTo go on, use \`@carl job resume ${id}\`. To stop for good, use \`@carl job end ${id}\`.`;
  }

  /** A resumed job gets a fresh count of idle check-ins. */
  resumed(id: string) {
    const schedule = this.find(id);
    if (schedule) this.write(id, { ...schedule.job, idle: 0, stopped: null });
  }

  /** Stores the owner's reply if one of their jobs in this thread asked something. */
  answer({ orgId, memberId, channelId, threadTs, text }: JobAnswer) {
    const rows = this.sql`SELECT id FROM schedules WHERE job IS NOT NULL AND status = 'active'
      AND creator = ${memberId} AND org_id IS ${orgId ?? null}
      AND channel_id = ${channelId} AND thread_ts = ${threadTs} ORDER BY created_at, id`;
    for (const { id } of z.array(z.object({ id: z.string() })).parse(rows)) {
      const schedule = this.find(id);
      if (!schedule?.job || !asks(schedule.job)) continue;
      this.write(id, { ...schedule.job, answer: text, idle: 0 });
      return id;
    }
  }

  /** The owner's change, without the timer a new rhythm needs. */
  change({ scheduleId: id, orgId, memberId, edit }: JobChange) {
    const schedule = this.find(id);
    if (!schedule || schedule.status === "deleted" || schedule.orgId !== (orgId ?? null))
      return "missing";
    if (schedule.creator !== memberId) return "forbidden";
    if (schedule.status === "done") return "done";
    const { job } = schedule;
    switch (edit.kind) {
      case "cap":
        this.write(id, { ...job, cap: edit.cap });
        break;
      case "goal":
        this.sql`UPDATE schedules SET prompt = ${edit.goal} WHERE id = ${id}`;
        this.write(id, { ...job, finished: false, idle: 0 });
        break;
      case "rhythm":
        this.write(id, { ...job, rule: edit.rule });
    }
    return "changed";
  }
}

/** An open question. Answered ones stay until a check-in has used them. */
const asks = ({ question, answer }: JobState): boolean => question !== null && answer === null;

const statuses = ({ plan }: Pick<JobState, "plan">) => plan.map(({ status }) => status).join();

function ended({ endAt, tz, job }: Job) {
  const date = endAt === null ? "" : ` (${formatScheduleEnd(endAt, tz)})`;
  const open = job.waiting !== null || asks(job);
  return `It reached its end date${date}${open ? " while it waited for you" : " before the goal was met"}.`;
}
