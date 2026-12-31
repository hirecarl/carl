import {
  ModelPriceUnavailableError,
  chatCommand,
  commandUsage,
  describeSchedule,
  formatLocal,
  formatScheduleEnd,
  formatUsd,
  isScheduleRequest,
  microUsd,
  memberId as slackMemberId,
  modelOptionValue,
  nextFire,
  parseSchedule,
  resolveScheduleModel,
  scheduleAction,
  scheduleWebhookBodyLimit,
  scheduleZone,
  findMcpPreset,
} from "@carl/core";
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
import { sameModel } from "./model-choices.js";
import { mcpSetupRequired, scheduleClauseNames } from "./mcp/workspace.js";
import type { RouteResult } from "./mcp/workspace.js";
import type {
  ScheduleChange,
  ScheduleFollowChange,
  ScheduleHistoryRow,
  ScheduleRecord,
} from "./schedule-records.js";
import { escapeSlack } from "@carl/slack";
import { channelLink, slackScheduleDescription } from "./schedule-handover-card.js";
import { shortSlackPrompt } from "./slack-text.js";
import { errorCode } from "./wiring/config.js";
import type { WorkspaceAgent } from "./workspace-agent.js";
import { webhookRunsPerWindow } from "./workspace-schedules.js";

type ScheduleCommandsStore = Pick<
  WorkspaceAgent,
  | "saveScheduleDraft"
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
>;
type SavedSchedule = Extract<
  Awaited<ReturnType<WorkspaceAgent["confirmScheduleDraft"]>>,
  { kind: "saved" }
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

export const scheduleHelp =
  `Try \`${commandUsage.reminder}\`, \`${commandUsage.recurring}\`, \`${commandUsage.interval}\`, \`${commandUsage.watch}\`, \`${commandUsage.webhook}\` or \`${commandUsage.githubSchedule}\`. ` +
  "For a new issue's label filter, put a colon or comma after the label, or put the label in double quotes. " +
  "Choose a model with `with model=<id>` before the task text. " +
  `Use \`${commandUsage.schedules}\` to list schedules, \`${commandUsage.manageSchedule}\` to manage them, ` +
  `\`${commandUsage.scheduleRuns}\` for recent runs and \`${commandUsage.scheduleWebhook}\` for a webhook URL. ` +
  `To end a recurring schedule, try \`${commandUsage.recurringWithEnd}\`. ` +
  `Use \`${commandUsage.setScheduleEnd}\` to set a date or \`${commandUsage.clearScheduleEnd}\` to clear it.` +
  " Use `schedule <id> handover @member` to offer a handover. " +
  "Use `schedule follow <id>` for result DMs or `schedule unfollow <id>` to stop. DM Carl `schedules` to see what you follow.";
const noDraft =
  "You don't have an open schedule draft in this thread. Drafts expire after 30 minutes.";
const webhookSetup =
  "Schedule webhooks need `CARL_AGENT_URL`, the public URL of Carl's agent. Ask whoever runs Carl to set it.";
const forbidden = "Only the creator or a workspace admin or owner can change this schedule.";

function missingSchedule(id: string) {
  return `I couldn't find schedule ${id}. Use \`schedules\` to check the ID.`;
}

function endLine(endAt: number | null, tz: string) {
  return endAt === null ? [] : [`Ends: ${formatScheduleEnd(endAt, tz)}`];
}

function connectionLine(ids: readonly string[]) {
  return ids.length ? [`Connections: ${ids.map((id) => `\`${id}\``).join(", ")}`] : [];
}

function listLine(schedule: ScheduleRecord & { followerCount: number }, viewer: string) {
  const {
    id,
    status,
    rule,
    nextFireAt,
    endAt,
    tz,
    channelId,
    prompt,
    webhook,
    model,
    creator,
    connectionIds,
    followerCount,
  } = schedule;
  const next = nextFireAt === null ? "No next run" : formatLocal(nextFireAt, tz);
  const trigger = webhook && rule.kind !== "webhook" ? " · webhook" : "";
  return [
    `\`${id}\``,
    status,
    (rule.kind === "slack" ? slackScheduleDescription(rule) : escapeSlack(describeSchedule(rule))) +
      trigger,
    model ? `\`${modelOptionValue(model)}\`` : "Workspace default model",
    ...connectionLine(channelId.startsWith("D") && creator !== viewer ? [] : connectionIds),
    next,
    ...endLine(endAt, tz),
    channelLink(channelId),
    shortSlackPrompt(prompt),
    `${String(followerCount)} ${followerCount === 1 ? "follower" : "followers"}`,
  ].join(" · ");
}

function runLine(run: ScheduleHistoryRow, tz: string) {
  const { occurrence, trigger, outcome, cost, permalink } = run;
  const link = permalink ? ` · <${permalink}|thread>` : "";
  const reason = run.reason ? ` · ${escapeSlack(run.reason)}` : "";
  return `${formatLocal(occurrence, tz)} · ${trigger} · ${outcome}${reason} · ${formatUsd(microUsd(cost))}${link}`;
}

/** The private message with a webhook URL. Only the secret's hash is stored, so it shows once. */
function webhookMessage(agentUrl: string, workspaceId: string, id: string, secret: string) {
  const url = `${agentUrl}/hooks/schedules/${workspaceId}/${id}/${secret}`;
  return [
    `Webhook URL for schedule \`${id}\`. Anyone with it can start a run, so keep it private:`,
    url,
    `Each POST with a JSON body of up to ${String(scheduleWebhookBodyLimit / 1024)} KiB starts a run, up to ${String(webhookRunsPerWindow)} an hour. Carl treats the body as untrusted data. \`@carl schedule webhook ${id}\` replaces the URL and the old one stops working.`,
    `Send a test: \`curl -X POST -H 'Content-Type: application/json' -d '{"hello":"world"}' ${url}\``,
  ].join("\n");
}

function changeReply(
  id: string,
  action: ScheduleChange["action"],
  result: Awaited<ReturnType<WorkspaceAgent["changeSchedule"]>>,
) {
  switch (result) {
    case "missing":
      return missingSchedule(id);
    case "forbidden":
      return forbidden;
    case "paused":
      return action === "run"
        ? `Schedule ${id} is paused. Resume it first.`
        : `Paused schedule ${id}.`;
    case "queued":
      return `Queued a run for schedule ${id}.`;
    case "pending":
      return `Saved the run for schedule ${id}. Carl will retry sending it to the queue.`;
    case "already queued":
      return `Schedule ${id} already has a run for this minute.`;
    case "busy":
      return `Schedule ${id} already has a run in progress.`;
    case "unchecked":
      return `Schedule ${id} hasn't read its address yet. Try again after its next check.`;
    case "slack only":
      return `Schedule ${id} runs when a Slack message matches its keyword.`;
    case "github only":
      return `Schedule ${id} runs when it receives a matching GitHub event.`;
    case "active":
      return `Resumed schedule ${id}.`;
    case "done":
      return `Schedule ${id} has no future runs.`;
    case "expired":
      return `Schedule ${id}'s end date has passed. Change or clear it to resume the schedule.`;
    case "ended":
      return `Schedule ${id} has no remaining runs through its end date. Change or clear the end date to resume it.`;
    case "deleted":
      return `Deleted schedule ${id}.`;
  }
}

async function readProfile(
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

/** Replies to a saved schedule, sends a webhook URL privately, and queues the test run. */
async function savedReply(
  message: InboundMessage,
  deps: ScheduleCommands,
  { schedule, secret, watchProblem }: SavedSchedule,
) {
  const { id, rule, nextFireAt, tz } = schedule;
  if (rule.kind === "slack") return `Saved schedule ${id}. It will run on matching Slack messages.`;
  if (rule.kind === "github")
    return `Saved schedule ${id}. It will run on matching GitHub events. Carl skips the test run because it needs an event.`;
  if (rule.kind === "watch") {
    const next = nextFireAt === null ? "" : ` Next check ${formatLocal(nextFireAt, tz)}.`;
    return watchProblem === undefined
      ? `Saved schedule ${id}. Carl saved what the address holds now and will post when it changes.${next}`
      : `Saved schedule ${id}, but the first check failed. ${watchProblem} Carl will keep trying.${next}`;
  }
  // A one-off's test would repeat its only run and charge twice.
  if (rule.kind !== "once") deps.testRun?.(schedule);
  if (nextFireAt !== null) return `Saved schedule ${id}. Next run ${formatLocal(nextFireAt, tz)}.`;
  const saved = `Saved schedule ${id}. It runs each time its webhook URL receives a POST.`;
  if (!secret || !deps.agentUrl) return `${saved} ${webhookSetup}`;
  await deps.sendPrivately(webhookMessage(deps.agentUrl, message.workspaceId, id, secret));
  return `${saved} I sent you the URL by direct message.`;
}

export async function scheduleCommand(message: InboundMessage, deps: ScheduleCommands) {
  const { workspaceId, channelId, threadTs, userId: memberId, trigger } = message;
  const command = chatCommand(message.text);
  const owner = { workspaceId, orgId: deps.orgId, channelId, threadTs, memberId };
  const explicit = trigger === "mention" || trigger === "direct";
  const missingDraft = explicit ? noDraft : undefined;
  if (/^confirm$/i.test(command)) {
    const result = await (await deps.store()).confirmScheduleDraft(owner);
    if (result.kind === "missing") return missingDraft;
    if (result.kind === "elapsed") return "That time has passed. Send a new scheduling request.";
    if (result.kind === "model_refused" || result.kind === "connection_refused")
      return result.error;
    return savedReply(message, deps, result);
  }
  if (/^cancel$/i.test(command)) {
    return (await (await deps.store()).cancelScheduleDraft(owner))
      ? "Schedule draft cancelled."
      : missingDraft;
  }
  if (!explicit) return;
  if (/^(schedules|schedule\s+list)$/i.test(command)) return listSchedules(message, deps);
  if (/^schedule\b/i.test(command)) {
    const [, handoverId, recipient] =
      /^schedule\s+([a-z2-7]{6})\s+handover\s+(cancel|<@[A-Z0-9_]+>)$/i.exec(command) ?? [];
    if (handoverId && recipient) {
      const target =
        recipient.toLowerCase() === "cancel" ? null : slackMemberId.parse(recipient.slice(2, -1));
      return (await deps.store()).offerScheduleHandover({
        workspaceId,
        orgId: deps.orgId,
        scheduleId: handoverId.toLowerCase(),
        memberId,
        target,
      });
    }
    const lower = command.toLowerCase();
    const runs = /^schedule\s+runs\s+([a-z2-7]{6})$/.exec(lower)?.[1];
    if (runs) return scheduleRuns(message, deps, runs);
    const [, remove, hook] = /^schedule\s+webhook\s+(delete\s+)?([a-z2-7]{6})$/.exec(lower) ?? [];
    if (hook) return changeWebhook(message, deps, hook, remove ? "delete" : "create");
    const [, setId, date] = /^schedule\s+([a-z2-7]{6})\s+until\s+([\s\S]+)$/i.exec(command) ?? [];
    if (setId && date) return changeScheduleEndDate(message, deps, setId.toLowerCase(), date);
    const clearId = /^schedule\s+([a-z2-7]{6})\s+no\s+end\s+date$/.exec(lower)?.[1];
    if (clearId) return changeScheduleEndDate(message, deps, clearId, null);
    const [, verb, id] = /^schedule\s+(\w+)\s+([a-z2-7]{6})$/.exec(lower) ?? [];
    if (id && (verb === "follow" || verb === "unfollow"))
      return changeFollow(message, deps, id, verb);
    const action = scheduleAction.safeParse(verb).data;
    return id && action ? changeSchedule(message, deps, id, action) : scheduleHelp;
  }
  if (!isScheduleRequest(command)) return;
  return draftSchedule(message, deps);
}

/** What `schedules` shows this member: their own, this channel's, or all for an admin. */
async function visibleTo(message: InboundMessage, deps: ScheduleCommands) {
  const { workspaceId, channelId, userId: memberId } = message;
  const { isAdmin } = await readProfile(deps, message);
  return { workspaceId, orgId: deps.orgId, channelId, memberId, isAdmin };
}

export async function listSchedules(message: InboundMessage, deps: ScheduleCommands) {
  const scope = await visibleTo(message, deps);
  const store = await deps.store();
  const schedules = await store.listWorkspaceSchedules(scope);
  const lines = schedules.map((schedule) => listLine(schedule, scope.memberId));
  if (message.trigger === "direct" && message.channelId.startsWith("D")) {
    const followed = await store.listFollowedSchedules(scope);
    if (followed.length) lines.push(`Following: ${followed.map((id) => `\`${id}\``).join(", ")}`);
  }
  return lines.length ? lines.join("\n") : "There are no saved schedules.";
}

export async function changeFollow(
  { workspaceId, userId: memberId }: InboundMessage,
  deps: ScheduleCommands,
  scheduleId: string,
  action: ScheduleFollowChange["action"],
) {
  return (await deps.store()).changeScheduleFollow({
    workspaceId,
    orgId: deps.orgId,
    memberId,
    scheduleId,
    action,
  });
}

/** A schedule's latest runs, for members who can see it in `schedules`. */
export async function scheduleRuns(message: InboundMessage, deps: ScheduleCommands, id: string) {
  const scope = await visibleTo(message, deps);
  const history = await (await deps.store()).listScheduleRuns({ ...scope, scheduleId: id });
  if (!history) return missingSchedule(id);
  const { endAt, tz, runs, connectionIds, skips } = history;
  const lines = [...endLine(endAt, tz), ...connectionLine(connectionIds)];
  if (!runs.length) lines.push(`Schedule ${id} has no runs yet.`);
  if (skips) {
    const { trigger, count, lastAt } = skips;
    const event = trigger === "github" ? "GitHub event" : "Slack message";
    lines.push(
      `Skipped ${String(count)} ${event}${count === 1 ? "" : "s"} in the last 30 days because of the limit of ${String(webhookRunsPerWindow)} runs an hour. Latest skip was ${formatLocal(lastAt, tz)}.`,
    );
  }
  return [...lines, ...runs.map((run) => runLine(run, tz))].join("\n");
}

type ChangeScope = Omit<ScheduleChange, "action" | "isAdmin">;

/** Tries a change as the member, then as an admin if the creator check refused it. */
async function asCreatorOrAdmin<Result>(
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

export async function changeSchedule(
  message: InboundMessage,
  deps: ScheduleCommands,
  id: string,
  action: ScheduleChange["action"],
) {
  const result = await asCreatorOrAdmin(
    message,
    deps,
    id,
    (store, scope, isAdmin) => store.changeSchedule({ ...scope, action, isAdmin }),
    (outcome) => outcome === "forbidden",
  );
  return changeReply(id, action, result);
}

export async function changeScheduleEndDate(
  message: InboundMessage,
  deps: ScheduleCommands,
  id: string,
  endDate: string | null,
) {
  const result = await asCreatorOrAdmin(
    message,
    deps,
    id,
    (store, scope, isAdmin) => store.changeScheduleEndDate({ ...scope, endDate, isAdmin }),
    ({ kind }) => kind === "forbidden",
  );
  switch (result.kind) {
    case "missing":
      return missingSchedule(id);
    case "forbidden":
      return forbidden;
    case "invalid":
      return result.message;
    case "saved":
      return `Schedule ${id} ends on ${result.date}.`;
    case "cleared":
      return `Cleared the end date for schedule ${id}.`;
  }
}

/** Creates, rotates or removes a schedule's webhook. A new URL goes only to the member, privately. */
export async function changeWebhook(
  message: InboundMessage,
  deps: ScheduleCommands,
  id: string,
  action: "create" | "delete",
) {
  const { agentUrl } = deps;
  if (!agentUrl) return webhookSetup;
  const result = await asCreatorOrAdmin(
    message,
    deps,
    id,
    (store, scope, isAdmin) => store.changeScheduleWebhook({ ...scope, action, isAdmin }),
    ({ kind }) => kind === "forbidden",
  );
  switch (result.kind) {
    case "missing":
      return missingSchedule(id);
    case "forbidden":
      return forbidden;
    case "none":
      return `Schedule ${id} has no webhook.`;
    case "webhook only":
      return `Schedule ${id} runs only on its webhook. Use \`schedule webhook ${id}\` for a new URL, or \`schedule delete ${id}\` to delete the schedule.`;
    case "slack only":
      return `Schedule ${id} uses a Slack message trigger.`;
    case "watch only":
      return `Schedule ${id} runs when the address it watches changes.`;
    case "github only":
      return `Schedule ${id} uses the GitHub App webhook.`;
    case "deleted":
      return `Removed the webhook from schedule ${id}. Its URL no longer works.`;
    case "created":
      await deps.sendPrivately(webhookMessage(agentUrl, message.workspaceId, id, result.secret));
      return result.rotated
        ? `Sent you a new webhook URL for schedule ${id} by direct message. The old URL no longer works.`
        : `Sent you the webhook URL for schedule ${id} by direct message.`;
  }
}

const minutesPerDay = 24 * 60;

/** How often an interval or watch schedule runs, and what that can add up to. */
function frequencyLines(rule: ScheduleRecord["rule"], daily: string | undefined) {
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

/** Saves a draft from a scheduling request and previews it, or says why it can't. */
export async function draftSchedule(
  message: InboundMessage,
  deps: ScheduleCommands,
  modelId?: string,
) {
  const { workspaceId, channelId, threadTs, messageTs, userId: memberId, trigger } = message;
  const owner = { workspaceId, orgId: deps.orgId, channelId, threadTs, memberId };
  const profile = await readProfile(deps, message);
  const zone = scheduleZone.safeParse(profile.tz);
  const tz = zone.data ?? "UTC";
  const now = deps.clock();
  const parsed = parseSchedule(message.text, memberId, now, tz, deps.modelChoices);
  if (!parsed) return;
  if ("error" in parsed) return parsed.error;
  const { prompt, rule, endAt = null } = parsed;
  let model = parsed.model;
  if (modelId !== undefined) {
    const selection = resolveScheduleModel(modelId, deps.modelChoices);
    if ("error" in selection) return selection.error;
    if (model && !sameModel(model, selection.model)) return "Choose one model for this schedule.";
    model = selection.model;
  }
  const webhook = rule.kind === "webhook";
  const github = rule.kind === "github";
  const watch = rule.kind === "watch";
  // Runs that start on something outside, so there is no test run to confirm.
  const event = github || rule.kind === "slack" || watch;
  if (webhook && !deps.agentUrl) return webhookSetup;
  if (github) {
    if (!deps.githubAccess) return "Ask an admin to set up the GitHub App and its webhook.";
    if ((await deps.githubAccess(rule.repo)).kind !== "ok")
      return `The workspace's GitHub App installation cannot access ${escapeSlack(rule.repo)}. Ask an admin to add the repository to the installation.`;
  }
  const next = nextFire(rule, tz, now, endAt);
  if (next === undefined && !webhook && !event)
    return "That time has passed. Choose a future time.";

  if (!deps.route && scheduleClauseNames(prompt).some((name) => findMcpPreset(name)))
    return mcpSetupRequired;
  const route = await deps.route?.(prompt);
  if (route?.kind === "refused") return route.message;
  const connections = route?.kind === "connections" ? route.connections : [];
  const personal = connections.find((connection) => connection.private);
  if (personal && (trigger !== "direct" || !channelId.startsWith("D"))) {
    return `${escapeSlack(personal.name)} is a private connection, so this schedule can only post in your DM with Carl. Send the request to Carl in a direct message.`;
  }

  let cost: string | undefined;
  let daily: string | undefined;
  try {
    const micros = deps.quote(prompt, webhook || event, model ?? deps.defaultModel);
    const perRun = Math.ceil(micros / 10_000) * 10_000;
    cost = formatUsd(microUsd(perRun));
    if (rule.kind === "interval")
      daily = formatUsd(microUsd(perRun * Math.ceil(minutesPerDay / rule.minutes)));
  } catch (error) {
    if (!(error instanceof ModelPriceUnavailableError)) throw error;
    if (!model) return error.message;
  }
  const destination = messageTs === threadTs ? null : threadTs;
  const refusal = await (
    await deps.store()
  ).saveScheduleDraft(owner, {
    prompt,
    rule,
    tz,
    threadTs: destination,
    connectionIds: connections.map(({ id }) => id),
    endAt,
    model: model ?? null,
  });
  if (refusal) return refusal.error;
  const location = channelLink(channelId);
  const escapedPrompt = escapeSlack(prompt);
  const previewPrompt =
    rule.kind === "once"
      ? escapedPrompt.replace(/^Remind &lt;(@[A-Z0-9_]+)&gt; to /, "Remind <$1> to ")
      : escapedPrompt;
  return [
    `*Prompt*\n${previewPrompt}`,
    `Posts in ${destination ? `this thread in ${location}` : location}.`,
    ...connections.map(({ name, id }) => `Uses the ${escapeSlack(name)} connection (\`${id}\`).`),
    ...(personal ? ["Its results post only in this DM because it uses a private connection."] : []),
    next === undefined
      ? webhook
        ? "Runs each time its webhook URL receives a POST. Carl sends you the URL privately after you confirm."
        : rule.kind === "slack"
          ? `${slackScheduleDescription(rule)}.`
          : `${escapeSlack(describeSchedule(rule))}.`
      : watch
        ? `${escapeSlack(describeSchedule(rule))}. The first check saves what it holds now without reporting.`
        : `Next run ${formatLocal(next, tz)}. ${describeSchedule(rule)}.`,
    ...endLine(endAt, tz),
    model
      ? `Uses model \`${modelOptionValue(model)}\`.`
      : `Uses the workspace default model at run time (currently \`${escapeSlack(modelOptionValue(deps.defaultModel))}\`).`,
    ...(zone.success ? [] : ["I couldn't find a valid Slack profile time zone, so I'm using UTC."]),
    cost
      ? `Estimated cost up to ${cost} per run.`
      : "A cost estimate is unavailable for this model.",
    ...frequencyLines(rule, daily),
    ...(event
      ? ["Carl charges each run to you."]
      : rule.kind === "once"
        ? []
        : [
            cost
              ? "Confirming runs a test now at the same estimated cost."
              : "Confirming runs a test now.",
          ]),
    ...(!event && parseGitHubReference(prompt) ? ["Coding runs also reserve sandbox time."] : []),
    `People in the destination channel and workspace admins and owners can see part of this prompt${watch ? " and the address" : ""} in \`schedules\`.`,
    "Reply `confirm` in this thread to save it, or `cancel`.",
  ].join("\n");
}
