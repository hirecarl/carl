import type { McpArguments } from "./mcp/contracts.js";
import type { CarlToolName } from "./commands.js";
import { mcpPresets } from "./mcp/presets.js";
import type { McpPreset } from "./mcp/presets.js";

/** Off: never offered or run. Auto: runs unattended. Ask: runs after a member approves the call. */
export type ToolPolicy = "off" | "auto" | "ask";

/**
 * What a task has seen so far. Untrusted content: connection tool results, and Slack messages
 * from outside the thread (ChatMessage.context set).
 */
export interface PolicyTaskState {
  readonly readUntrusted: boolean;
  /** A webhook, GitHub event or Slack message started this scheduled run. */
  readonly outsideTrigger?: boolean | undefined;
  readonly grantUntrusted?: boolean;
}

/** Facts about one connection tool, from the workspace tool cache. */
export interface PolicyTool {
  readonly name: string;
  /** True also when the tool's annotations failed to parse. */
  readonly destructiveHint: boolean;
  /** The server marks the tool read-only. Counts only together with an admin's `allow`. */
  readonly readOnlyHint?: boolean;
  /** Carl classed this call as a read of a connected REST API (ADR 0050), never the API itself. */
  readonly restRead?: boolean;
  /** Has a stored input schema within the size limit. */
  readonly usableSchema: boolean;
  /** Admin override from `connection <id> allow|deny <tool>`. */
  readonly access: "allow" | "deny" | "always" | null;
}

export interface PolicyConnection {
  readonly preset: McpPreset | null;
}

/**
 * A tool on its preset's curated read list, or a read of a REST API, that is not destructive, not
 * denied and has a usable schema. The only connection tools a schedule's test run calls (ADR 0034);
 * an admin's `allow` doesn't count, because an allowed tool may write.
 */
export function isKnownRead(tool: PolicyTool, connection: PolicyConnection): boolean {
  return (
    tool.access !== "deny" &&
    tool.access !== "always" &&
    tool.usableSchema &&
    !tool.destructiveHint &&
    (tool.restRead === true ||
      (connection.preset !== null && mcpPresets[connection.preset].readOnly.has(tool.name)))
  );
}

/** Curated writes whose effect stays inside the connected service. */
export function canAlwaysAllow(
  tool: PolicyTool,
  connection: PolicyConnection,
  args: McpArguments,
): boolean {
  if (tool.access === "deny" || tool.destructiveHint || !tool.usableSchema) return false;
  if (isKnownRead({ ...tool, access: null }, connection)) return true;
  if (connection.preset === null) return false;
  const fields = mcpPresets[connection.preset].alwaysAllowWrites?.get(tool.name);
  if (fields === undefined || !Object.keys(args).every((name) => fields.includes(name))) {
    return false;
  }
  // save_issue updates when an ID is supplied. Team and project are create-only under a grant.
  return (
    connection.preset !== "linear" ||
    tool.name !== "save_issue" ||
    !Object.hasOwn(args, "id") ||
    (!Object.hasOwn(args, "team") && !Object.hasOwn(args, "project"))
  );
}

/**
 * The policy for one connection tool (ADR 0028 section 4). A read-only hint alone grants nothing:
 * only a preset's curated list or an admin's `allow` makes a tool Auto. When outside text started
 * the run, `allow` covers only tools the server marks read-only, so writes still ask.
 */
export function decideToolPolicy(
  tool: PolicyTool,
  connection: PolicyConnection,
  task: PolicyTaskState,
  args?: McpArguments,
): ToolPolicy {
  if (tool.access === "deny" || !tool.usableSchema) return "off";
  if (tool.destructiveHint) return "ask";
  // Outside text started the run: neither a grant nor an `allow` covers a write.
  if (tool.access === "always")
    return !task.readUntrusted &&
      !task.outsideTrigger &&
      task.grantUntrusted === false &&
      args !== undefined &&
      canAlwaysAllow(tool, connection, args)
      ? "auto"
      : "ask";
  const allowed = tool.access === "allow" && (!task.outsideTrigger || tool.readOnlyHint === true);
  const knownRead = isKnownRead(tool, connection) || allowed;
  // Any other tool may write. ADR 0012: after untrusted content every write asks; connection
  // writes ask in any case, so for them the rule changes nothing today.
  if (!knownRead && task.readUntrusted) return "ask";
  return knownRead ? "auto" : "ask";
}

const carlReads = new Set<CarlToolName>([
  "list_connections",
  "list_schedules",
  "list_schedule_runs",
  "list_memory",
]);
/** Actions that delete something, or that let a job spend more or do something else. */
const carlAsks: Partial<Record<CarlToolName, readonly string[]>> = {
  manage_connection: ["disconnect"],
  manage_schedule: ["delete"],
  schedule_webhook: ["delete"],
  change_memory: ["delete"],
  manage_job: ["end", "set_cap", "set_end_date", "set_goal", "set_rhythm"],
};

/** The policy for one of Carl's own tools and the action it was called with. */
export function decideCarlToolPolicy(
  tool: CarlToolName,
  action: string | undefined,
  task: PolicyTaskState,
): ToolPolicy {
  if (carlReads.has(tool) || (tool === "manage_job" && (action === "list" || action === "view")))
    return "auto";
  // Later tasks follow a skill's text, so a member always sees it before it is saved (ADR 0047).
  if (tool === "change_skill") return "ask";
  if (action !== undefined && carlAsks[tool]?.includes(action)) return "ask";
  return task.readUntrusted ? "ask" : "auto";
}
