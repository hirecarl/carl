import {
  chatCommand,
  commandUsage,
  describeSchedule,
  formatLocal,
  formatScheduleEnd,
  formatUsd,
  isRepeating,
  jobLimits,
  microUsd,
  parseScheduleEndDate,
  parseScheduleTiming,
  schedulePrompt,
  scheduleZone,
  usd,
} from "@carl/core";
import type { InboundMessage, JobCommands } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import type { JobChange } from "./job-records.js";
import { readLimitAmount } from "./limit-amount.js";
import type { RouteResult } from "./mcp/workspace.js";
import { asCreatorOrAdmin, visibleTo } from "./schedule-commands.js";
import { readProfile, scheduleConnectionLines, scheduleQuote } from "./schedule-preview.js";
import type { ScheduleCommands } from "./schedule-preview.js";
import type { ScheduleRecord } from "./schedule-records.js";
import { shortSlackPrompt } from "./slack-text.js";

type JobRequest = Parameters<JobCommands["create"]>[0];
type ManageRequest = Parameters<JobCommands["manage"]>[0];

export interface JobDraftDeps extends ScheduleCommands {
  /** Checks connection IDs as the member. Absent when connections are off. */
  readonly routeConnections?: (ids: string[]) => Promise<RouteResult>;
  /** The workspace pays its AI provider itself, so Carl sees no cost to hold against the cap. */
  readonly ownKey: boolean;
  /** Posts in the thread as Carl, so the member confirms exactly what was saved. */
  readonly post: (text: string) => Promise<void>;
}

const missing = (id: string) => `I couldn't find job ${id}. Use \`jobs\` to check the ID.`;
const notOwner = "Only the member who started this job can change that.";
const rhythmHelp = `Choose a rhythm that repeats, such as \`every weekday at 9am\` or \`every 4 hours\`, with at least ${String(jobLimits.minIntervalMinutes)} minutes between check-ins.`;
const capHelp = `Choose a cap between ${formatUsd(usd(jobLimits.minCapUsd))} and ${formatUsd(usd(jobLimits.maxCapUsd))}, such as \`$20\`.`;
const statusMark = { todo: "•", doing: "→", done: "✓", dropped: "✗" };

function readRhythm(value: string, now: number, tz: string) {
  const timing = parseScheduleTiming(value, now, tz);
  if ("error" in timing) return { error: rhythmHelp };
  const { rule } = timing;
  const tooOften = rule.kind === "interval" && rule.minutes < jobLimits.minIntervalMinutes;
  return tooOften || !isRepeating(rule) ? { error: rhythmHelp } : { rule };
}

/** Saves a job draft and posts it. Nothing runs until the member replies `confirm`. */
export async function draftJob(message: InboundMessage, deps: JobDraftDeps, request: JobRequest) {
  const { workspaceId, channelId, threadTs, userId: memberId } = message;
  const { goal, doneWhen, plan, connectionIds = [] } = request;
  const now = deps.clock();
  const tz = scheduleZone.safeParse((await readProfile(deps, message)).tz).data ?? "UTC";
  const timing = readRhythm(request.rhythm, now, tz);
  if ("error" in timing) return timing.error;
  const { rule } = timing;
  const defaultEnd = new Date(now + jobLimits.defaultDays * 24 * 60 * 60_000);
  const end = parseScheduleEndDate(
    request.endDate ?? defaultEnd.toISOString().slice(0, 10),
    rule,
    now,
    tz,
  );
  if ("error" in end) return end.error;
  const route = connectionIds.length ? await deps.routeConnections?.(connectionIds) : undefined;
  if (connectionIds.length && route?.kind !== "connections")
    return route?.kind === "refused" ? route.message : "Those connections aren't available.";
  const connections = route?.kind === "connections" ? route.connections : [];
  const personal = connections.find((connection) => connection.private);
  if (personal && !channelId.startsWith("D"))
    return `${escapeSlack(personal.name)} is a private connection, so a job can use it only in your direct message with Carl.`;
  const quote = scheduleQuote(deps, goal, rule, false, null);
  if ("error" in quote) return quote.error;

  const cap = usd(request.capUsd.toFixed(2));
  const owner = { workspaceId, orgId: deps.orgId, channelId, threadTs, memberId };
  const store = await deps.store();
  const refusal = await store.saveScheduleDraft(owner, {
    prompt: goal,
    rule,
    tz,
    threadTs,
    connectionIds: connections.map(({ id }) => id),
    endAt: end.endAt,
    job: { doneWhen, cap, plan: plan.map((step) => ({ step, status: "todo" })) },
  });
  if (refusal) return refusal.error;
  const draft = [
    `*Job draft for <@${memberId}>*`,
    `*Goal*\n${escapeSlack(goal)}`,
    `*Done when*\n${escapeSlack(doneWhen)}`,
    `*First plan*\n${plan.map((step, index) => `${String(index + 1)}. ${escapeSlack(step)}`).join("\n")}`,
    `*Check-ins:* ${describeSchedule(rule)}, in this thread. The first one starts when you confirm.`,
    `*Ends:* ${formatScheduleEnd(end.endAt, tz)}, or earlier when the goal is met.`,
    `*Spending cap:* ${formatUsd(cap)} in total, charged to you. ${quote.line}`,
    ...(deps.ownKey
      ? [
          "This workspace pays its AI provider directly, so Carl can't count that cost toward the cap. Only costs that Carl charges count.",
        ]
      : []),
    ...scheduleConnectionLines(connections),
    "Changes in other services ask you first, unless you already allowed them. Carl pauses the job if it stops making progress.",
    "Reply `confirm` in this thread to start the job, or `cancel`.",
  ].join("\n");
  try {
    await deps.post(draft);
  } catch (error) {
    // A draft the member never saw must not be confirmed later.
    await store.cancelScheduleDraft(owner);
    throw error;
  }
  return "Carl posted the job draft in this thread. Nothing runs until the member replies `confirm`. Say that in one sentence and don't repeat the draft.";
}

export function jobStarted({ id, rule, nextFireAt, tz }: ScheduleRecord) {
  const next = nextFireAt === null ? "" : ` The next one is ${formatLocal(nextFireAt, tz)}.`;
  return `Started job \`${id}\`. The first check-in starts now.${next} ${describeSchedule(rule)}.\nUse \`job ${id}\` to see it and \`job pause|resume|end ${id}\` to control it.`;
}

async function visibleJobs(message: InboundMessage, deps: ScheduleCommands) {
  const scope = await visibleTo(message, deps);
  const schedules = await (await deps.store()).listWorkspaceSchedules(scope);
  return schedules.filter(({ job }) => job !== null);
}

type VisibleJob = Awaited<ReturnType<typeof visibleJobs>>[number];

function jobLine({ id, status, prompt, nextFireAt, endAt, tz, job }: VisibleJob) {
  const waits = job?.question && job.answer === null ? "waiting for your answer" : undefined;
  return [
    `\`${id}\``,
    status === "done" ? "ended" : (waits ?? (job?.waiting ? "waiting for an approval" : status)),
    shortSlackPrompt(prompt),
    nextFireAt === null ? "no next check-in" : `next check-in ${formatLocal(nextFireAt, tz)}`,
    ...(endAt === null ? [] : [`ends ${formatScheduleEnd(endAt, tz)}`]),
  ].join(" · ");
}

async function listJobs(message: InboundMessage, deps: ScheduleCommands) {
  const jobs = await visibleJobs(message, deps);
  return jobs.length
    ? jobs.map(jobLine).join("\n")
    : "There are no jobs. Ask Carl to work on a goal over several days to start one.";
}

async function viewJob(message: InboundMessage, deps: ScheduleCommands, id: string) {
  const job = (await visibleJobs(message, deps)).find((visible) => visible.id === id);
  if (!job) return;
  const { workspaceId, channelId, userId } = message;
  // What a job found stays in its own conversation, or goes to its owner's DM.
  const ownDm = job.creator === userId && channelId.startsWith("D");
  if (job.channelId !== channelId && !ownDm)
    return `${jobLine(job)}\nThe plan and notes show only in the job's own channel, or to its owner in a direct message with Carl.`;
  const store = await deps.store();
  const view = await store.jobStatus({ workspaceId, scheduleId: id });
  if (!view) return;
  const { job: state, budget, notes } = view;
  return [
    jobLine(job),
    `*Goal*\n${escapeSlack(job.prompt)}`,
    `*Done when*\n${escapeSlack(state.doneWhen)}`,
    `*Plan*\n${state.plan.map(({ step, status }) => `${statusMark[status]} ${escapeSlack(step)}`).join("\n")}`,
    ...(notes ? [`*Notes*\n${escapeSlack(notes)}`] : []),
    ...(state.question && state.answer === null
      ? [`*Question for <@${job.creator}>*\n${escapeSlack(state.question)}`]
      : []),
    ...(state.stopped && job.status !== "active" ? [`*Why it stopped*\n${state.stopped}`] : []),
    `${describeSchedule(job.rule)} · spent ${budget} · started by <@${job.creator}>`,
  ].join("\n");
}

const isJob = async (message: InboundMessage, deps: ScheduleCommands, id: string) =>
  (await (await deps.store()).jobStatus({ workspaceId: message.workspaceId, scheduleId: id })) !==
  undefined;

async function controlJob(
  message: InboundMessage,
  deps: ScheduleCommands,
  id: string,
  action: "pause" | "resume" | "end",
) {
  if (!(await isJob(message, deps, id))) return missing(id);
  const result = await asCreatorOrAdmin(
    message,
    deps,
    id,
    (store, scope, isAdmin) =>
      store.changeSchedule({ ...scope, isAdmin, action: action === "end" ? "delete" : action }),
    (outcome) => outcome === "forbidden",
  );
  switch (result) {
    case "missing":
      return missing(id);
    case "forbidden":
      return "Only the member who started this job or a workspace admin or owner can do that.";
    case "deleted":
      return `Ended job \`${id}\`. Carl won't run it again.`;
    case "paused":
      return `Paused job \`${id}\`.`;
    case "active":
      return `Resumed job \`${id}\`.`;
    case "expired":
    case "ended":
      return `Job \`${id}\` has no check-in left before its end date. Set a later one with \`job ${id} until <date>\`.`;
    default:
      return `Job \`${id}\` has ended.`;
  }
}

async function setEndDate(
  message: InboundMessage,
  deps: ScheduleCommands,
  id: string,
  endDate: string,
) {
  if (!(await isJob(message, deps, id))) return missing(id);
  const result = await asCreatorOrAdmin(
    message,
    deps,
    id,
    (store, scope) => store.changeScheduleEndDate({ ...scope, endDate, isAdmin: false }),
    () => false,
  );
  if (result.kind === "saved") return `Job \`${id}\` now ends on ${result.date}.`;
  if (result.kind === "invalid") return result.message;
  return result.kind === "forbidden" ? notOwner : missing(id);
}

async function editJob(
  { workspaceId, userId: memberId }: InboundMessage,
  deps: ScheduleCommands,
  id: string,
  edit: JobChange["edit"],
  saved: string,
) {
  const store = await deps.store();
  const change = { workspaceId, orgId: deps.orgId, memberId, scheduleId: id, edit };
  switch (await store.changeJob(change)) {
    case "changed":
      return saved;
    case "forbidden":
      return notOwner;
    case "done":
      return `Job \`${id}\` has ended.`;
    default:
      return missing(id);
  }
}

/** Runs one job action, typed or from the model. Viewing an unknown job returns undefined. */
export async function manageJob(
  message: InboundMessage,
  deps: ScheduleCommands,
  { action, id, value }: ManageRequest,
) {
  if (action === "list") return listJobs(message, deps);
  if (!id) return "Give the job's ID. Use `jobs` to see it.";
  if (action === "view") return viewJob(message, deps, id);
  if (action === "pause" || action === "resume" || action === "end")
    return controlJob(message, deps, id, action);
  if (!value) return "Give the new value.";
  switch (action) {
    case "set_end_date":
      return setEndDate(message, deps, id, value);
    case "set_cap": {
      const cap = readLimitAmount(value);
      if (!cap || cap < usd(jobLimits.minCapUsd) || cap > usd(jobLimits.maxCapUsd)) return capHelp;
      const text = `Job \`${id}\` can now spend up to ${formatUsd(microUsd(cap))} in total.`;
      return editJob(message, deps, id, { kind: "cap", cap }, text);
    }
    case "set_goal": {
      const goal = schedulePrompt.safeParse(value.trim());
      if (!goal.success) return "The goal can have up to 2,000 characters.";
      const text = `Saved the new goal of job \`${id}\`. The next check-in updates the plan.`;
      return editJob(message, deps, id, { kind: "goal", goal: goal.data }, text);
    }
    case "set_rhythm": {
      const store = await deps.store();
      const { workspaceId } = message;
      const tz = scheduleZone.safeParse((await readProfile(deps, message)).tz).data ?? "UTC";
      const timing = readRhythm(value, deps.clock(), tz);
      if ("error" in timing) return timing.error;
      if (!(await store.jobStatus({ workspaceId, scheduleId: id }))) return missing(id);
      const text = `Job \`${id}\` now checks in ${describeSchedule(timing.rule).replace(/^E/, "e")}.`;
      return editJob(message, deps, id, { kind: "rhythm", rule: timing.rule }, text);
    }
  }
}

const jobId = "([a-z2-7]{6})";
const control = new RegExp(`^job\\s+(pause|resume|end)\\s+${jobId}$`, "i");
const view = new RegExp(`^job\\s+${jobId}$`, "i");
const edit = new RegExp(`^job\\s+${jobId}\\s+(cap|until|goal:|rhythm:)\\s*([\\s\\S]+)$`, "i");
const edits = {
  cap: "set_cap",
  until: "set_end_date",
  "goal:": "set_goal",
  "rhythm:": "set_rhythm",
} as const;

/** The typed job commands. Anything else that starts with "job" is a normal request. */
export function parseJobCommand(text: string): ManageRequest | undefined {
  const command = chatCommand(text).trim();
  if (/^jobs$/i.test(command)) return { action: "list" };
  const viewed = view.exec(command)?.[1];
  if (viewed) return { action: "view", id: viewed.toLowerCase() };
  const [, verb, target] = control.exec(command) ?? [];
  if (verb && target) {
    const action = verb.toLowerCase();
    if (action === "pause" || action === "resume" || action === "end")
      return { action, id: target.toLowerCase() };
  }
  const [, id, field, value] = edit.exec(command) ?? [];
  const action = Object.entries(edits).find(([name]) => name === field?.toLowerCase())?.[1];
  if (id && action && value) return { action, id: id.toLowerCase(), value };
}

export const jobHelp = `Use \`${commandUsage.jobs}\` to list jobs, \`${commandUsage.viewJob}\` to see one and \`${commandUsage.manageJob}\` to control it. Change it with \`${commandUsage.setJobCap}\`, \`${commandUsage.setJobEnd}\`, \`${commandUsage.setJobGoal}\` or \`${commandUsage.setJobRhythm}\`.`;
