import type { ToolSet } from "ai";
import { carlToolsEstimate } from "./carl-tools.js";
import { fileToolEstimate, fileTools } from "./file-tools.js";
import type { Attachments } from "./file-tools.js";
import { readFileEstimate } from "./read-file.js";
import { scheduleTools, scheduleToolsEstimate } from "./schedule-tools.js";
import type { ScheduledRun } from "./task.js";

interface ToolGroup {
  readonly tools: ToolSet;
  /** The definitions as JSON, "" when the task doesn't have these tools. */
  readonly estimate: string;
}

interface SharedToolOptions {
  /** Carl's own commands, when the task has them. */
  readonly commands: ToolSet | undefined;
  readonly schedule: ScheduledRun | undefined;
  readonly outside: boolean;
  readonly attachments: Attachments;
  readonly skills: ToolGroup;
  readonly analysis: ToolGroup;
  readonly media: ToolGroup;
  readonly readers: ToolSet;
}

/** The tools chat and connection tasks both offer, with their definitions for the size estimate. */
export function sharedTools(options: SharedToolOptions) {
  const { commands, schedule, outside, attachments, skills, analysis, media, readers } = options;
  const groups: ToolGroup[] = [
    ...(commands ? [{ tools: commands, estimate: carlToolsEstimate }] : []),
    skills,
    ...(schedule
      ? [{ tools: scheduleTools(schedule, outside), estimate: scheduleToolsEstimate }]
      : []),
    { tools: fileTools(attachments), estimate: fileToolEstimate },
    analysis,
    media,
    { tools: readers, estimate: readers.read_file ? readFileEstimate : "" },
  ];
  const tools = groups.reduce<ToolSet>((all, group) => ({ ...all, ...group.tools }), {});
  return { tools, estimates: groups.map(({ estimate }) => estimate).filter(Boolean) };
}
