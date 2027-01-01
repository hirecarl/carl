import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import {
  commandUsage,
  connectionAction,
  memoryAction,
  scheduleAction,
  scheduleEditAction,
  toolAccess,
} from "../commands.js";
import type { CarlToolName, JobToolName } from "../commands.js";
import { memberId } from "../ids.js";
import { connectionId } from "../mcp/contracts.js";
import { skillDescription, skillLimits, skillName, skillScope } from "../skills/skill.js";
import { decideCarlToolPolicy } from "../tool-policy.js";
import type { PendingCall, ToolGate } from "./approval.js";
import { runJobTool } from "./job-tools.js";
import type { JobCommands } from "./job-tools.js";
import { toolsEstimate } from "./tool-estimate.js";

/** The tools every task with commands gets. Jobs are a group of their own. */
type CommandToolName = Exclude<CarlToolName, JobToolName>;

/**
 * Runs Carl's own commands for one task's member, org and conversation. Each method returns the
 * text the matching command would reply with. Permission rules live behind these methods.
 * Destructive actions (disconnect, schedule delete, memory delete) run only after approval.
 */
export interface CarlCommands {
  connect(input: { target: string; name?: string; private: boolean }): Promise<string>;
  listConnections(): Promise<string>;
  manageConnection(input: {
    id: string;
    action: "reconnect" | "enable" | "disable" | "disconnect";
  }): Promise<string>;
  setToolAccess(input: {
    id: string;
    tool: string;
    access: z.output<typeof toolAccess>;
  }): Promise<string>;
  createSchedule(input: z.output<typeof inputs.create_schedule>): Promise<string>;
  listSchedules(): Promise<string>;
  manageSchedule(input: z.output<typeof scheduleManagement>): Promise<string>;
  listScheduleRuns(input: { id: string }): Promise<string>;
  /** Sends a new webhook URL to the member privately; the result never contains it. */
  scheduleWebhook(input: { id: string; action: "create" | "delete" }): Promise<string>;
  remember(input: { fact: string }): Promise<string>;
  listMemory(): Promise<string>;
  editMemory(input: { id: number; fact: string }): Promise<string>;
  deleteMemory(input: { id: number }): Promise<string>;
  /** Runs only after the member approved the exact text. */
  changeSkill(input: z.output<typeof approvedSkillChange>): Promise<string>;
  /** Absent where jobs don't apply, such as API requests. */
  readonly jobs?: JobCommands;
}

const scheduleId = z.string().regex(/^[a-z2-7]{6}$/);
const scheduleManagement = z.object({
  id: scheduleId,
  action: z.enum([
    ...scheduleAction.options,
    ...scheduleEditAction.options,
    "set_end_date",
    "handover",
    "follow",
    "unfollow",
  ]),
  value: z.string().min(1).max(2_000).optional(),
  endDate: z.string().max(64).nullable().optional(),
  member: memberId.optional(),
});
const factId = z.int().positive();
const fact = z.string().min(1).max(1_000);
const skillChange = z.object({
  action: z.enum(["save", "delete", "add"]),
  name: skillName,
  scope: skillScope,
  description: skillDescription.optional(),
  instructions: z.string().min(1).max(skillLimits.chatInstructions).optional(),
});
/** `warning` is Carl's own note on the approval message, never the model's: its input drops it. */
const approvedSkillChange = skillChange.extend({ warning: z.string().optional() });
const outsideText =
  "Carl read text from other people or services before writing this. Check that every instruction is one you want Carl to follow.";
const none = z.object({});
const same = (usage: string) => `Same as \`${usage}\`.`;

const inputs = {
  connect: z.object({
    target: z
      .string()
      .min(1)
      .max(2_048)
      // Examples only: every preset would cost each task more than all the other tools.
      .describe(
        "An app's preset key, such as linear, github or google-sheets, an MCP URL, or api <base URL> for a REST API",
      ),
    name: z.string().max(32).optional(),
    private: z.boolean().optional(),
  }),
  list_connections: none,
  manage_connection: z.object({ id: connectionId, action: connectionAction }),
  set_tool_access: z.object({
    id: connectionId,
    tool: z.string().min(1).max(128),
    access: toolAccess,
  }),
  create_schedule: z.object({
    request: z.string().min(1).max(4_000),
    model: z.string().min(1).max(250).optional(),
  }),
  list_schedules: none,
  manage_schedule: scheduleManagement,
  list_schedule_runs: z.object({ id: scheduleId }),
  schedule_webhook: z.object({ id: scheduleId, action: z.enum(["create", "delete"]) }),
  remember: z.object({ fact }),
  list_memory: none,
  change_memory: z.object({ id: factId, action: memoryAction, fact: fact.optional() }),
  change_skill: skillChange,
} satisfies Record<CommandToolName, z.ZodType>;

const descriptions: Record<CommandToolName, string> = {
  connect:
    "Send a setup link. Use name to label a custom server or API and private to limit access to the member.",
  list_connections: `List connections and IDs. ${same(commandUsage.connections)}`,
  manage_connection: `${same(commandUsage.manageConnection)} A member approves disconnect first.`,
  set_tool_access: same(commandUsage.toolAccess),
  create_schedule: `Draft to confirm. Examples: \`${commandUsage.recurringWithEnd}\`, \`on message "phrase" in <#C1>: task\`, \`watch <URL> every 5 minutes\`. model: requested ID.`,
  list_schedules: `List schedules and IDs. ${same(commandUsage.schedules)}`,
  manage_schedule:
    "set_task/time/model draft with value. Reply confirm to save. set_end_date takes endDate or null. handover takes member ID. Delete asks first.",
  list_schedule_runs: same(commandUsage.scheduleRuns),
  schedule_webhook: `${same(commandUsage.scheduleWebhook)} Create also replaces the URL. A member approves delete first.`,
  remember: `Save a fact for this conversation. ${same(commandUsage.remember)}`,
  list_memory: `List saved facts and IDs. ${same(commandUsage.memory)}`,
  change_memory: `Same as \`${commandUsage.editMemory}\` or \`${commandUsage.deleteMemory}\`. A member approves delete first.`,
  change_skill:
    "Save (create or replace), delete or add a starter skill when asked. A member approves the text first. personal: only for this member. Save needs instructions and a description of what it does and when to use it.",
};

/** Runs one Carl tool call. The input is parsed again with the tool's own schema. */
function runCarlTool(commands: CarlCommands, name: CommandToolName, input: unknown) {
  switch (name) {
    case "connect": {
      const { target, name: alias, private: isPrivate } = inputs.connect.parse(input);
      return commands.connect({ target, ...(alias ? { name: alias } : {}), private: !!isPrivate });
    }
    case "list_connections":
      return commands.listConnections();
    case "manage_connection":
      return commands.manageConnection(inputs.manage_connection.parse(input));
    case "set_tool_access":
      return commands.setToolAccess(inputs.set_tool_access.parse(input));
    case "create_schedule":
      return commands.createSchedule(inputs.create_schedule.parse(input));
    case "list_schedules":
      return commands.listSchedules();
    case "manage_schedule":
      return commands.manageSchedule(inputs.manage_schedule.parse(input));
    case "list_schedule_runs":
      return commands.listScheduleRuns(inputs.list_schedule_runs.parse(input));
    case "schedule_webhook":
      return commands.scheduleWebhook(inputs.schedule_webhook.parse(input));
    case "remember":
      return commands.remember(inputs.remember.parse(input));
    case "list_memory":
      return commands.listMemory();
    case "change_memory": {
      const { id, action, fact: text } = inputs.change_memory.parse(input);
      if (action === "delete") return commands.deleteMemory({ id });
      if (!text) return Promise.resolve("Give the new text of the fact to edit it.");
      return commands.editMemory({ id, fact: text });
    }
    case "change_skill":
      return commands.changeSkill(approvedSkillChange.parse(input));
  }
}

/** Runs a call a member approved, exactly as stored. */
export function runApprovedCarlCall(
  commands: CarlCommands,
  { tool: name, args }: Extract<PendingCall, { kind: "carl" }>,
) {
  if (name !== "create_job" && name !== "manage_job") return runCarlTool(commands, name, args);
  return commands.jobs
    ? runJobTool(commands.jobs, name, args)
    : Promise.resolve("Jobs aren't available here.");
}

function toolArguments(input: object) {
  return z
    .record(z.string(), z.json())
    .parse(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));
}

/**
 * Carl's command tools, the same on every step and every task. Each call is decided with
 * `decideCarlToolPolicy`; an Ask call is held for a member's approval instead of running.
 */
export function carlTools(commands: CarlCommands, gate: ToolGate, onOutsideContent?: () => void) {
  const gated = <Input extends object>(name: CommandToolName, inputSchema: z.ZodType<Input>) =>
    tool({
      description: descriptions[name],
      inputSchema,
      execute: (input: Input, { toolCallId }) => {
        const action =
          "action" in input && typeof input.action === "string" ? input.action : undefined;
        if (decideCarlToolPolicy(name, action, gate) === "ask") {
          const args = toolArguments(
            name === "change_skill" && gate.readUntrusted
              ? { warning: outsideText, ...input }
              : input,
          );
          return Promise.resolve(gate.hold({ kind: "carl", toolCallId, tool: name, args }));
        }
        if (name === "list_schedules" || name === "list_memory") onOutsideContent?.();
        return runCarlTool(commands, name, input);
      },
    });
  return {
    connect: gated("connect", inputs.connect),
    list_connections: gated("list_connections", inputs.list_connections),
    manage_connection: gated("manage_connection", inputs.manage_connection),
    set_tool_access: gated("set_tool_access", inputs.set_tool_access),
    create_schedule: gated("create_schedule", inputs.create_schedule),
    list_schedules: gated("list_schedules", inputs.list_schedules),
    manage_schedule: gated("manage_schedule", inputs.manage_schedule),
    list_schedule_runs: gated("list_schedule_runs", inputs.list_schedule_runs),
    schedule_webhook: gated("schedule_webhook", inputs.schedule_webhook),
    remember: gated("remember", inputs.remember),
    list_memory: gated("list_memory", inputs.list_memory),
    change_memory: gated("change_memory", inputs.change_memory),
    change_skill: gated("change_skill", inputs.change_skill),
  } satisfies Record<CommandToolName, ToolSet[string]>;
}

/** The tool definitions as the provider receives them, for reservation estimates and size checks. */
export const carlToolsEstimate = toolsEstimate(descriptions, inputs);
