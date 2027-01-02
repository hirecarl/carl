import type { ToolSet } from "ai";
import type { ToolGate } from "./approval.js";
import { carlTools, carlToolsEstimate } from "./carl-tools.js";
import type { CarlCommands } from "./carl-tools.js";
import { fileToolEstimate, fileTools } from "./file-tools.js";
import type { Attachments } from "./file-tools.js";
import { jobRunTools, jobTools } from "./job-tools.js";
import { scheduleTools, scheduleToolsEstimate } from "./schedule-tools.js";
import type { ScheduledRun } from "./task.js";

interface ToolGroup {
  readonly tools: ToolSet;
  /** The definitions as JSON, "" when the task doesn't have these tools. */
  readonly estimate: string;
}

interface SharedToolOptions {
  /** Carl's own commands, when the task has them. */
  readonly commands: CarlCommands | undefined;
  readonly gate: ToolGate;
  /** Whether the reply is going to the member alone. */
  readonly isPrivate?: () => boolean;
  readonly onOutsideContent?: () => void;
  readonly schedule: ScheduledRun | undefined;
  readonly outside: boolean;
  readonly attachments: Attachments;
  readonly skills: ToolGroup;
  readonly analysis: ToolGroup;
  readonly media: ToolGroup;
  readonly pages: ToolGroup;
  readonly question: ToolGroup;
}

/** The tools chat and connection tasks both offer, with their definitions for the size estimate. */
export function sharedTools(options: SharedToolOptions) {
  const {
    commands,
    gate,
    schedule,
    outside,
    attachments,
    skills,
    analysis,
    media,
    pages,
    question,
  } = options;
  const isPrivate = options.isPrivate ?? (() => false);
  const groups: ToolGroup[] = [
    ...(commands
      ? [
          {
            tools: carlTools(commands, gate, options.onOutsideContent),
            estimate: carlToolsEstimate,
          },
        ]
      : []),
    ...(commands?.jobs ? [jobTools(commands.jobs, gate, isPrivate)] : []),
    skills,
    ...(schedule
      ? [
          schedule.job
            ? jobRunTools(schedule.job)
            : { tools: scheduleTools(schedule, outside), estimate: scheduleToolsEstimate },
        ]
      : []),
    { tools: fileTools(attachments), estimate: fileToolEstimate },
    analysis,
    media,
    pages,
    question,
  ];
  const tools = groups.reduce<ToolSet>((all, group) => ({ ...all, ...group.tools }), {});
  return { tools, estimates: groups.map(({ estimate }) => estimate).filter(Boolean) };
}
