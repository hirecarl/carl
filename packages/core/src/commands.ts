import { z } from "zod";

/**
 * Carl's text commands. The exact parsers, their help text and the model tool descriptions are
 * all built from these, so the tools can't drift from what a member can type.
 */
export const connectionAction = z.enum(["reconnect", "enable", "disable", "disconnect"]);
export const toolAccess = z.enum(["allow", "deny", "ask"]);
export const scheduleAction = z.enum(["run", "pause", "resume", "delete"]);
export const scheduleEditAction = z.enum(["set_task", "set_time", "set_model"]);
export const jobAction = z.enum([
  "list",
  "view",
  "pause",
  "resume",
  "end",
  "set_cap",
  "set_end_date",
  "set_goal",
  "set_rhythm",
]);
export const memoryAction = z.enum(["edit", "delete"]);

const connectionActions = connectionAction.options.join("|");

export const commandUsage = {
  connect: "connect <preset|URL> [as <name>] [private]",
  connectApi: "connect api <base URL> [as <name>] [private]",
  connections: "connections",
  manageConnection: `${connectionActions} <id>`,
  toolAccess: `connection <id> ${toolAccess.options.join("|")} <tool>`,
  memberLevel: "connection <id> members read|write",
  reminder: "remind me tomorrow at 9am to send the invoice",
  recurring: "every Monday at 9 post a summary",
  recurringWithEnd: "every weekday at 9am until Jan 31, post a summary",
  interval: "every 5 minutes check the open alerts",
  watch: "watch https://example.com/changelog every 15 minutes and tell me what changed",
  webhook: "on webhook summarize the Linear issue in the payload",
  githubSchedule: "on github issue opened in owner/repo label bug: summarize the issue",
  schedules: "schedules",
  manageSchedule: `schedule ${scheduleAction.options.join("|")} <id>`,
  setScheduleTask: "schedule <id> task: <new task>",
  setScheduleTime: "schedule <id> time: <new timing>",
  setScheduleModel: "schedule <id> model <model id|default>",
  setScheduleEnd: "schedule <id> until <date>",
  clearScheduleEnd: "schedule <id> no end date",
  scheduleRuns: "schedule runs <id>",
  scheduleWebhook: "schedule webhook [delete] <id>",
  jobs: "jobs",
  viewJob: "job <id>",
  manageJob: "job pause|resume|end <id>",
  setJobCap: "job <id> cap $20",
  setJobEnd: "job <id> until <date>",
  setJobGoal: "job <id> goal: <new goal>",
  setJobRhythm: "job <id> rhythm: <new rhythm>",
  remember: "remember that <fact>",
  memory: "memory",
  editMemory: "memory edit <ID> <fact>",
  deleteMemory: "memory delete <ID>",
  skills: "skills",
  showSkill: "skill <name>",
  runSkill: "skill run <name> [request]",
  deleteSkill: "skill delete <name>",
  addSkill: "skill add <name>",
};

/** Carl's own commands as model tools. */
export const carlToolName = z.enum([
  "connect",
  "list_connections",
  "manage_connection",
  "set_tool_access",
  "create_schedule",
  "list_schedules",
  "manage_schedule",
  "list_schedule_runs",
  "schedule_webhook",
  "remember",
  "list_memory",
  "change_memory",
  "change_skill",
  "create_job",
  "manage_job",
]);
export type CarlToolName = z.output<typeof carlToolName>;
/** Offered as their own group, only to tasks that may start jobs (ADR 0056). */
export type JobToolName = "create_job" | "manage_job";

export const commandInstruction =
  "Carl has no slash commands. Use your tools for connections, schedules, jobs, memory and skills, and never give third-party setup steps for them.";
