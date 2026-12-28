import { decodeSlackMessage } from "./slack-message.js";
import { z } from "zod";
import { modelOptionValue } from "../model.js";
import type { ModelSpec } from "../model.js";
import {
  addDays,
  endOfLocalDay,
  localDate,
  nextFire,
  scheduleRule,
  weekday,
  zonedToUtc,
} from "./zoned-time.js";
import type { ScheduleRule } from "./zoned-time.js";

export const schedulePrompt = z.string().min(1).max(2_000);
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const reminder = /^remind\s+me\b/i;
const webhook = /^on\s+webhook\b/i;
// Needs the channel and what follows it, so a question that starts with "on message" stays a chat.
const slackMessage =
  /^on\s+message\s+(?=(?:"[^"\r\n]*"|[^"\r\n]+?)\s+in\s+(?:<#[^>\r\n]+>|#[^\s:]+)\s*(?::|with\s))/i;
const github = /^on\s+github\s+(?=(?:issue|pr)\b)/i;
// Without "at", only a colon or `use` after the time marks a request; other such lines are chat.
const recurring =
  /^every\s+(.+?)(?:\s+at\b\s*|\s+(?=\d{1,2}(?::\d{2}(?:\s*[ap]m)?|\s*[ap]m)(?::\s|,?\s+use\s))|$)/i;
const clock = /^(noon|midnight|\d{1,2}(?:[:.]\d{2})?(?:\s*[ap]m)?)(?=\s|,|:(?:\s|$)|\.(?:\s|$)|$)/i;
const extraTime = /^(?:and|or)\s+(?:at\s+)?(?:\d|noon\b|midnight\b)/i;
const timeHelp =
  "I couldn't read the time. Try `remind me at 3pm to send the invoice` or `every Monday at 9 post a summary`.";
const promptHelp = "Tell me what to do, in 2,000 characters or fewer.";
const endDateHelp = "Use an end date like `2027-01-31`, `Jan 31` or `31 January 2027`.";
const beforeFirst = "The end date is before the first occurrence.";
const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const monthPattern = months
  .map((month) => (month.length === 3 ? month : `${month.slice(0, 3)}(?:${month.slice(3)})?`))
  .join("|");
const monthFirst = `(${monthPattern})\\s+(\\d{1,2})`;
const dayFirst = `(\\d{1,2})\\s+(${monthPattern})`;
const optionalYear = "(?:,?\\s+(\\d{4})(?!\\d))?";
const isoDate = z.iso.date();
const endDatePrefix = new RegExp(
  `^until\\s+(\\d{4}-\\d{2}-\\d{2}|(?:${monthFirst}|${dayFirst})${optionalYear})`,
  "i",
);
const endSeparator = /^(?:\s*[,:.]\s*|(\s+to\s+)|\s+(?=with\s)|$)/i;
const dateLikeUntil = new RegExp(
  `^until\\s+(?:\\d{4}-|(?:${monthPattern})\\s+\\d|\\d{1,2}\\s+(?:${monthPattern})\\b)`,
  "i",
);
const namedDate = new RegExp(`^(?:${monthFirst}|${dayFirst})${optionalYear}$`, "i");

function readEndClause(value: string, choices: readonly ModelSpec[]) {
  // Read the whole date first so a comma before the year cannot become the prompt separator.
  const match = endDatePrefix.exec(value);
  if (!match?.[1]) return;
  const tail = value.slice(match[0].length);
  const separator = endSeparator.exec(tail);
  if (!separator) return;
  const prompt = tail.slice(separator[0].length).trim();
  if (separator[1]) return { date: match[1], prompt };
  const selection = readModel(prompt, choices);
  if ("error" in selection) return selection;
  return { date: match[1], prompt: selection.rest, model: selection.model };
}

function readEndDate(value: string, today: string) {
  if (isoDate.safeParse(value).success) return value;
  const [, firstMonth, firstDay, secondDay, secondMonth, year] = namedDate.exec(value) ?? [];
  const month = (firstMonth ?? secondMonth)?.slice(0, 3).toLowerCase();
  const index = months.findIndex((name) => name.slice(0, 3).toLowerCase() === month);
  if (index === -1) return;
  const suffix = `-${String(index + 1).padStart(2, "0")}-${(firstDay ?? secondDay ?? "").padStart(2, "0")}`;
  if (year) return isoDate.safeParse(year + suffix).data;
  if (!isoDate.safeParse("2000" + suffix).success) return;
  const currentYear = Number(today.slice(0, 4));
  for (let candidate = currentYear; candidate <= currentYear + 8; candidate++) {
    const date = String(candidate).padStart(4, "0") + suffix;
    if (date >= today && isoDate.safeParse(date).success) return date;
  }
}

/** A date through which a weekly schedule may run, expressed as an exclusive UTC bound. */
export function parseScheduleEndDate(
  value: string,
  rule: ScheduleRule,
  now: number,
  tz: string,
  armedOccurrence: number | null = null,
): { error: string } | { endAt: number } {
  if (rule.kind !== "weekly") return { error: "Only recurring schedules can have an end date." };
  const today = localDate(now, tz);
  const date = readEndDate(value.trim(), today);
  if (!date) return { error: endDateHelp };
  if (date < today) return { error: "The end date is in the past." };
  const twoYearsAhead = `${String(Number(today.slice(0, 4)) + 2).padStart(4, "0")}${today.slice(4)}`;
  const latest = isoDate.safeParse(twoYearsAhead).data ?? twoYearsAhead.slice(0, -2) + "28";
  if (date > latest) return { error: "Choose an end date no more than 2 years from today." };
  const endAt = endOfLocalDay(date, tz);
  if (endAt === undefined)
    return { error: "That date does not exist in the schedule's time zone." };
  if (
    (armedOccurrence === null || armedOccurrence >= endAt) &&
    nextFire(rule, tz, now, endAt) === undefined
  )
    return { error: beforeFirst };
  return { endAt };
}

export function chatCommand(text: string): string {
  return text.trim().replace(/^<@[A-Z0-9_]+>\s*/i, "");
}

export function isScheduleRequest(command: string): boolean {
  return (
    reminder.test(command) ||
    webhook.test(command) ||
    github.test(command) ||
    slackMessage.test(command) ||
    readRecurrence(command) !== undefined
  );
}

function readTime(value: string) {
  const token = clock.exec(value)?.[0];
  if (!token) return;
  const tail = value.slice(token.length);
  const separator = /^(?:\s*[,:]|\.)/.exec(tail)?.[0];
  const rest = tail.slice(separator?.length ?? 0).trimStart();
  switch (token.toLowerCase()) {
    case "noon":
      return { time: "12:00", rest, separator };
    case "midnight":
      return { time: "00:00", rest, separator };
  }
  const [, hours, minutes = "00", period] =
    /^(\d{1,2})(?:[:.](\d{2}))?(?:\s*([ap]m))?$/i.exec(token) ?? [];
  const hour = Number(hours);
  if (Number(minutes) > 59 || (period ? hour < 1 || hour > 12 : hour > 23)) return;
  const adjusted = period ? (hour % 12) + (period.toLowerCase() === "pm" ? 12 : 0) : hour;
  return { time: `${String(adjusted).padStart(2, "0")}:${minutes}`, rest, separator };
}

function weeklyDays(pattern: string): number[] | undefined {
  if (pattern === "day") return [0, 1, 2, 3, 4, 5, 6];
  if (pattern === "weekday") return [1, 2, 3, 4, 5];
  const days = pattern.replace(/^week\s+on\s+/, "").split(/\s+and\s+/);
  const indices = days.map((day) => weekdays.indexOf(day));
  if (indices.includes(-1)) return;
  return [...new Set(indices)].sort((a, b) => a - b);
}

function readRecurrence(command: string) {
  const head = recurring.exec(command);
  const pattern = head?.[1]?.toLowerCase();
  if (!head || !pattern) return;
  const days = weeklyDays(pattern);
  if (days) return { days, tail: command.slice(head[0].length) };
}

function oneOffDate(day: string | undefined, time: string, now: number, tz: string) {
  const today = localDate(now, tz);
  if (day === "tomorrow") return addDays(today, 1);
  const futureToday = zonedToUtc(today, time, tz) > now;
  if (!day) return futureToday ? today : addDays(today, 1);
  if (day === "today") return futureToday ? today : undefined;
  const wanted = weekdays.indexOf(day.replace(/^on\s+/, ""));
  if (wanted === -1) return;
  const offset = (wanted - weekday(today) + 7) % 7;
  return addDays(today, offset === 0 && !futureToday ? 7 : offset);
}

type ParseResult =
  | { prompt: string; rule: ScheduleRule; endAt?: number; model?: ModelSpec }
  | { error: string }
  | undefined;

function matchingModels(value: string, choices: readonly ModelSpec[]) {
  const qualified = choices.find((spec) => modelOptionValue(spec) === value);
  if (qualified) return [qualified];
  const ids = choices.filter(({ id }) => id === value);
  if (ids.length) return ids;
  return choices.filter(({ provider, id }) => `${provider}/${id}` === value);
}

export function resolveScheduleModel(
  value: string,
  choices: readonly ModelSpec[],
): { model: ModelSpec } | { error: string } {
  const [model, ...others] = matchingModels(value, choices);
  if (model && !others.length) return { model };
  if (model) {
    const ids = [model, ...others].slice(0, 4).map(modelOptionValue).join(", ");
    return { error: `That model ID matches multiple providers. Use one of these IDs: ${ids}.` };
  }
  const ids = choices.slice(0, 4).map(modelOptionValue).join(", ");
  return {
    error: ids
      ? `That model isn't available in this workspace. Try one of these IDs: ${ids}.`
      : "There are no models available to select in this workspace.",
  };
}

function readModel(
  value: string,
  choices: readonly ModelSpec[],
): { rest: string; model?: ModelSpec; separator?: boolean } | { error: string } {
  const match = /^with\s+(model=)?([^\s,]*)/i.exec(value);
  if (!match) return { rest: value };
  const [, explicit, token = ""] = match;
  // Match the complete token first so punctuation that belongs to an ID stays intact.
  const id = matchingModels(token, choices).length ? token : token.replace(/[.:]$/, "");
  if (!explicit && !matchingModels(id, choices).length) return { rest: value };
  const selection = resolveScheduleModel(id, choices);
  if ("error" in selection) return selection;
  const tail = value.slice(match[0].length);
  const separator = id !== token || /^\s*[,:]/.test(tail);
  return { ...selection, rest: tail.replace(/^\s*[,:]?\s*/, ""), separator };
}

function readTriggeredPrompt(
  rule: ScheduleRule,
  value: string,
  choices: readonly ModelSpec[],
): Exclude<ParseResult, undefined> {
  const selection = readModel(value.trim().replace(/^[,:]\s*/, ""), choices);
  if ("error" in selection) return selection;
  const { model, rest: prompt } = selection;
  return schedulePrompt.safeParse(prompt).success
    ? { rule, prompt, ...(model && { model }) }
    : { error: promptHelp };
}

function readGitHub(
  command: string,
  choices: readonly ModelSpec[],
): Exclude<ParseResult, undefined> {
  const tail = command.replace(github, "");
  const opened = /^(issue|pr)\s+opened\s+in\s+([^\s,:]+)(?=$|[\s,:])/i.exec(tail);
  const labeled = /^issue\s+labeled\s+("[^"]+"|[^",:]+?)\s+in\s+([^\s,:]+)(?=$|[\s,:])/i.exec(tail);
  const head = opened ?? labeled;
  const rest = tail.slice(head?.[0].length ?? 0);
  const filter =
    opened?.[1]?.toLowerCase() === "issue"
      ? /^\s+label\s+("[^"]+"(?=$|[\s,:])|[^\s",:]+(?=\s*[,:]))/i.exec(rest)
      : undefined;
  const label = labeled?.[1] ?? filter?.[1];
  const rule = scheduleRule.safeParse({
    kind: "github",
    repo: head?.[2],
    event: labeled
      ? "issue_labeled"
      : opened?.[1]?.toLowerCase() === "pr"
        ? "pr_opened"
        : "issue_opened",
    label: label?.replace(/^"|"$/g, ""),
  });
  if (!rule.success)
    return {
      error: "Use `on github issue opened in owner/repo: <task>` with a GitHub repository name.",
    };
  return readTriggeredPrompt(rule.data, rest.slice(filter?.[0].length ?? 0), choices);
}

function readSlackMessage(command: string, choices: readonly ModelSpec[]) {
  // Slack clients often turn typed quotes into curly ones.
  const tail = command.replace(slackMessage, "").replace(/^[“”]([^“”"]*)[“”]/, '"$1"');
  const head = /^("[^"]*"|[^"]+?)\s+in\s+<#(C[A-Z0-9]+)(?:\|[^>]+)?>\s*(?=:|with\s)/i.exec(tail);
  if (!head)
    return {
      error:
        'Use `on message "deploy failed" in <channel link>: <task>`. Pick the channel in Slack to insert its link.',
    };
  const rule = scheduleRule.safeParse({
    kind: "slack",
    channelId: head[2],
    keyword: decodeSlackMessage(head[1]?.replace(/^"|"$/g, "") ?? ""),
  });
  if (!rule.success) return { error: "Use a keyword or phrase with 2 to 80 characters." };
  return readTriggeredPrompt(rule.data, tail.slice(head[0].length), choices);
}

export function parseSchedule(
  text: string,
  creator: string,
  now: number,
  tz: string,
  choices: readonly ModelSpec[] = [],
): ParseResult {
  const command = chatCommand(text);
  if (slackMessage.test(command)) return readSlackMessage(command, choices);
  if (github.test(command)) return readGitHub(command, choices);
  if (webhook.test(command)) {
    return readTriggeredPrompt({ kind: "webhook" }, command.replace(webhook, ""), choices);
  }
  const head = /^remind\s+me(?:\s+(today|tomorrow|on\s+\w+))?\s+at\s+/i.exec(command);
  if (!head && reminder.test(command)) return { error: timeHelp };
  const recurrence = head ? undefined : readRecurrence(command);
  if (!head && !recurrence) return;
  const parsed = readTime(head ? command.slice(head[0].length) : (recurrence?.tail ?? ""));
  if (!parsed || (recurrence && extraTime.test(parsed.rest))) return { error: timeHelp };
  const selection = readModel(parsed.rest, choices);
  if ("error" in selection) return selection;
  const { rest, model } = selection;
  const { time } = parsed;
  const modelField = model ? { model } : {};
  const separated = parsed.separator ?? selection.separator;
  if (!recurrence) {
    if (!separated && dateLikeUntil.test(rest)) {
      return { error: "One-off reminders can't have an end date." };
    }
    const date = oneOffDate(head?.[1]?.toLowerCase(), time, now, tz);
    if (!date) return { error: "Choose a future day and time, such as `tomorrow at 9am`." };
    const action = /^to\s+([\s\S]+)$/i.exec(rest)?.[1]?.trim();
    if (!action) return { error: promptHelp };
    const prompt = `Remind <@${creator}> to ${action}${action.endsWith(".") ? "" : "."}`;
    return schedulePrompt.safeParse(prompt).success
      ? { rule: { kind: "once", date, time }, prompt, ...modelField }
      : { error: promptHelp };
  }
  const rule = { kind: "weekly", days: recurrence.days, time } satisfies ScheduleRule;
  const clause =
    parsed.separator === "." || selection.separator ? undefined : readEndClause(rest, choices);
  if (clause) {
    if ("error" in clause) return clause;
    if (model && clause.model) return { error: "Choose one model for this schedule." };
    const end = parseScheduleEndDate(clause.date, rule, now, tz);
    if ("error" in end) return end;
    const pinned = model ?? clause.model;
    return schedulePrompt.safeParse(clause.prompt).success
      ? { rule, prompt: clause.prompt, ...end, ...(pinned && { model: pinned }) }
      : { error: promptHelp };
  }
  if (!separated && dateLikeUntil.test(rest)) return { error: endDateHelp };
  const prompt = rest.replace(/^to(?:\s+|$)/i, "").trim();
  if (!schedulePrompt.safeParse(prompt).success) return { error: promptHelp };
  return { prompt, rule, ...modelField };
}
