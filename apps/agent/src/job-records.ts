import {
  clockScheduleRule,
  jobDoneWhen,
  jobStep,
  jobUpdate,
  memberId,
  microUsd,
  orgId,
  schedulePrompt,
  workspaceId,
} from "@carl/core";
import { z } from "zod";

const money = z.int().positive().transform(microUsd);

/** What a job's draft adds to a schedule draft (ADR 0056). */
export const jobDraft = z.object({
  doneWhen: jobDoneWhen,
  cap: money,
  plan: z.array(jobStep),
});

/**
 * A job's own state, in the `job` column of its schedule's row. Everything else, such as the goal,
 * notes, end date, owner and runs, is the schedule's.
 */
export const jobState = jobDraft.extend({
  /** The check-in rhythm. The `rule` column holds a timerless rule an older deployment can read. */
  rule: clockScheduleRule,
  /** Check-ins in a row that changed nothing in the plan. */
  idle: z.int().nonnegative(),
  /** What a check-in asked the owner, until a later check-in has used the answer. */
  question: z.string().nullable(),
  answer: z.string().nullable(),
  /** The check-in that waits for an approval, and when that request has surely ended. */
  waiting: z.object({ occurrence: z.int(), until: z.int() }).nullable(),
  /** A check-in reported that the goal is met. */
  finished: z.boolean(),
  /** Why the job last paused or ended, in a sentence. */
  stopped: z.string().nullable(),
});
export type JobState = z.output<typeof jobState>;

// The schedule records import this file, so the keys are spelled out here.
const jobKey = z.object({
  workspaceId,
  scheduleId: z.string().regex(/^[a-z2-7]{6}$/),
});

export const jobSave = jobKey.extend({ change: jobUpdate });
export type JobSave = z.output<typeof jobSave>;

export const jobWait = jobKey.extend({ occurrence: z.int(), until: z.int() });
export type JobWait = z.output<typeof jobWait>;

/** An approval a check-in waited for was decided or expired. `limit` stopped the rest of its work. */
export const jobWaitEnd = jobKey.extend({
  occurrence: z.int(),
  done: z.boolean(),
  limit: z.string().optional(),
});
export type JobWaitEnd = z.output<typeof jobWaitEnd>;

export const jobAnswer = z.object({
  workspaceId,
  orgId: orgId.optional(),
  memberId,
  channelId: z.string().min(1),
  threadTs: z.string().min(1),
  text: z.string().min(1).max(4_000),
});
export type JobAnswer = z.output<typeof jobAnswer>;

/** A change by the job's owner. Pause, resume, end and the end date are the schedule's own. */
export const jobChange = jobKey.extend({
  orgId: orgId.optional(),
  memberId,
  edit: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("cap"), cap: money }),
    z.object({ kind: z.literal("goal"), goal: schedulePrompt }),
    z.object({ kind: z.literal("rhythm"), rule: clockScheduleRule }),
  ]),
});
export type JobChange = z.output<typeof jobChange>;
