import { tool } from "ai";
import { z } from "zod";
import type { SuspendedTask } from "./approval.js";
import type { ScheduledRun, TaskInput } from "./task.js";
import { toolsEstimate } from "./tool-estimate.js";

/** The most a schedule keeps between runs, in characters. */
export const scheduleNotesLimit = 2_000;
/** The largest webhook body a schedule accepts, in bytes. */
export const scheduleWebhookBodyLimit = 16 * 1024;

const descriptions = {
  update_schedule_notes:
    "Replace this schedule's notes, which its next run receives. The notes are empty until a run saves them. Save what the next run needs, such as totals, what changed and IDs seen, so its report can say what changed since this run.",
};
const inputs = {
  update_schedule_notes: z.object({ notes: z.string().max(scheduleNotesLimit) }),
};

/**
 * Whether outside content started the run. A resumed run has no payload, so the stored answer
 * comes first. A webhook schedule's test run says what a real run, which has a payload, would do.
 */
export function startedOutside(
  { schedule: run, outside }: Pick<TaskInput, "schedule" | "outside">,
  saved?: Pick<SuspendedTask, "outsideTrigger">,
) {
  return (
    saved?.outsideTrigger ??
    (outside === true || run?.payload !== undefined || Boolean(run?.testRun && run.noPayload))
  );
}

/**
 * Tools for a scheduled run. The notes are the schedule's own state, so saving them runs without
 * approval (Auto), except in a run that outside content started: later runs receive the notes, so
 * a sender could plant instructions there. The definitions are fixed text, so the prompt cache
 * holds across runs.
 */
export function scheduleTools(run: ScheduledRun, outside: boolean) {
  return {
    update_schedule_notes: tool({
      description: descriptions.update_schedule_notes,
      inputSchema: inputs.update_schedule_notes,
      execute: async ({ notes }) => {
        if (run.testRun) return "Test run: notes not saved.";
        if (outside) return "Notes can't be changed in a run started by outside content.";
        try {
          await run.saveNotes(notes);
        } catch {
          return "Carl couldn't save the notes.";
        }
        return "Saved the notes for the next run.";
      },
    }),
  };
}

/** The tool definitions as the provider receives them, for reservation estimates. */
export const scheduleToolsEstimate = toolsEstimate(descriptions, inputs);
