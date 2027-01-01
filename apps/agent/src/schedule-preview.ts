import { ModelPriceUnavailableError, findMcpPreset, formatUsd, microUsd } from "@carl/core";
import type {
  InboundMessage,
  Logger,
  MemberProfiles,
  MicroUsd,
  ModelSpec,
  OrgId,
  RepoAccess,
} from "@carl/core";
import { parseGitHubReference } from "@carl/github";
import { escapeSlack } from "@carl/slack";
import { mcpSetupRequired, scheduleClauseNames } from "./mcp/workspace.js";
import type { RouteResult } from "./mcp/workspace.js";
import type { ScheduleChange, ScheduleRecord } from "./schedule-records.js";
import { errorCode } from "./wiring/config.js";
import type { WorkspaceAgent } from "./workspace-agent.js";
import { webhookRunsPerWindow } from "./workspace-schedules.js";

export type ScheduleCommandsStore = Pick<
  WorkspaceAgent,
  | "saveScheduleDraft"
  | "scheduleForEdit"
  | "saveScheduleEditDraft"
  | "confirmScheduleDraft"
  | "cancelScheduleDraft"
  | "listWorkspaceSchedules"
  | "listFollowedSchedules"
  | "changeScheduleFollow"
  | "changeSchedule"
  | "changeScheduleEndDate"
  | "listScheduleRuns"
  | "changeScheduleWebhook"
  | "offerScheduleHandover"
  | "jobStatus"
  | "changeJob"
>;
export interface ScheduleCommands {
  readonly store: () => Promise<ScheduleCommandsStore>;
  readonly profiles: MemberProfiles;
  readonly logger: Logger;
  readonly orgId: OrgId | undefined;
  readonly clock: () => number;
  readonly defaultModel: ModelSpec;
  readonly modelChoices: readonly ModelSpec[];
  readonly quote: (prompt: string, webhook: boolean, model: ModelSpec) => MicroUsd;
  readonly githubAccess?: (repo: string) => Promise<RepoAccess>;
  readonly route?: (prompt: string) => Promise<RouteResult>;
  /** The agent's public origin. Schedule webhooks need it. */
  readonly agentUrl: string | undefined;
  /** Sends text only the member sees. The command's reply says where it went. */
  readonly sendPrivately: (text: string) => Promise<void>;
  /** Runs a test of a schedule `confirm` just saved, after the reply is posted. */
  readonly testRun?: (schedule: ScheduleRecord) => void;
}

export async function readProfile(
  { profiles, logger }: ScheduleCommands,
  { workspaceId, userId }: InboundMessage,
): ReturnType<MemberProfiles["memberProfile"]> {
  try {
    return await profiles.memberProfile(workspaceId, userId);
  } catch (error) {
    logger.warn("schedule.member_profile.failed", { code: errorCode(error) });
    return { isAdmin: false };
  }
}

/** What `schedules` shows this member: their own, this channel's, or all for an admin. */
export async function visibleTo(message: InboundMessage, deps: ScheduleCommands) {
  const { workspaceId, channelId, userId: memberId } = message;
  const { isAdmin } = await readProfile(deps, message);
  return { workspaceId, orgId: deps.orgId, channelId, memberId, isAdmin };
}

type ChangeScope = Omit<ScheduleChange, "action" | "isAdmin">;

/** Tries a change as the member, then as an admin if the creator check refused it. */
export async function asCreatorOrAdmin<Result>(
  message: InboundMessage,
  deps: ScheduleCommands,
  scheduleId: string,
  change: (store: ScheduleCommandsStore, scope: ChangeScope, isAdmin: boolean) => Promise<Result>,
  refused: (result: Result) => boolean,
) {
  const store = await deps.store();
  const { workspaceId, userId: memberId } = message;
  const scope = { workspaceId, orgId: deps.orgId, scheduleId, memberId };
  const result = await change(store, scope, false);
  if (refused(result) && (await readProfile(deps, message)).isAdmin)
    return change(store, scope, true);
  return result;
}

export function missingSchedule(id: string) {
  return `I couldn't find schedule ${id}. Use \`schedules\` to check the ID.`;
}

const minutesPerDay = 24 * 60;

/** How often an interval or watch schedule runs, and what that can add up to. */
export function frequencyLines(rule: ScheduleRecord["rule"], daily: string | undefined) {
  if (rule.kind === "interval") {
    const runs = String(Math.ceil(minutesPerDay / rule.minutes));
    return [
      `That is up to ${runs} runs and posts a day${daily ? `, about ${daily} a day at most` : ""}. A run is skipped while the one before it is still going.`,
    ];
  }
  if (rule.kind !== "watch") return [];
  const most = Math.min(Math.ceil(minutesPerDay / rule.minutes), webhookRunsPerWindow * 24);
  return [
    `Checks are free. Only a change starts a run, so at most ${String(most)} a day and ${String(webhookRunsPerWindow)} an hour. Writes in those runs ask you first.`,
  ];
}

export const confirmSchedulePrompt = "Reply `confirm` in this thread to save it, or `cancel`.";

export function schedulePromptText(prompt: string, rule: ScheduleRecord["rule"]) {
  const escaped = escapeSlack(prompt);
  return rule.kind === "once"
    ? escaped.replace(/^Remind &lt;(@[A-Z0-9_]+)&gt; to /, "Remind <$1> to ")
    : escaped;
}

type ScheduleConnections = Extract<RouteResult, { kind: "connections" }>["connections"];

export async function routeSchedulePrompt(
  prompt: string,
  deps: Pick<ScheduleCommands, "route">,
): Promise<
  | { error: string }
  | { connections: ScheduleConnections; personal: ScheduleConnections[number] | undefined }
> {
  if (!deps.route && scheduleClauseNames(prompt).some((name) => findMcpPreset(name)))
    return { error: mcpSetupRequired };
  const route = await deps.route?.(prompt);
  if (route?.kind === "refused") return { error: route.message };
  const connections = route?.kind === "connections" ? route.connections : [];
  return { connections, personal: connections.find((connection) => connection.private) };
}

export function scheduleConnectionLines(connections: ScheduleConnections) {
  return connections.map(({ name, id }) => `Uses the ${escapeSlack(name)} connection (\`${id}\`).`);
}

export function scheduleQuote(
  deps: Pick<ScheduleCommands, "quote" | "defaultModel">,
  prompt: string,
  rule: ScheduleRecord["rule"],
  outside: boolean,
  model: ModelSpec | null,
): { error: string } | { cost: string | undefined; daily: string | undefined; line: string } {
  let cost: string | undefined;
  let daily: string | undefined;
  try {
    const micros = deps.quote(prompt, outside, model ?? deps.defaultModel);
    const perRun = Math.ceil(micros / 10_000) * 10_000;
    cost = formatUsd(microUsd(perRun));
    if (rule.kind === "interval")
      daily = formatUsd(microUsd(perRun * Math.ceil(minutesPerDay / rule.minutes)));
  } catch (error) {
    if (!(error instanceof ModelPriceUnavailableError)) throw error;
    if (!model) return { error: error.message };
  }
  return {
    cost,
    daily,
    line: cost
      ? `Estimated cost up to ${cost} per run.`
      : "A cost estimate is unavailable for this model.",
  };
}

export function scheduleCodingLines(prompt: string, event: boolean) {
  return !event && parseGitHubReference(prompt) ? ["Coding runs also reserve sandbox time."] : [];
}
