import { decodeSlackMessage } from "./slack-message.js";
import { z } from "zod";
import { modelOptionValue } from "../model.js";
import { checkOutboundUrl } from "../mcp/outbound.js";
import type { ModelSpec } from "../model.js";
import {
  addDays,
  endOfLocalDay,
  isRepeating,
  localDate,
  maxIntervalMinutes,
  minIntervalMinutes,
  nextFire,
  scheduleRule,
  weekday,
  zonedToUtc,
} from "./zoned-time.js";
import type { ScheduleRule } from "./zoned-time.js";

/** The most a schedule keeps between runs, in characters. */
export const scheduleNotesLimit = 2_000;
export const schedulePrompt = z.string().min(1).max(2_000);
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const reminder = /^remind\s+me\b/i;
const reminderHead = /^remind\s+me(?:\s+(today|tomorrow|on\s+\w+))?\s+at\s+/i;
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
const intervalPhrase = "every\\s+(?:(\\d{1,4})\\s*)?(minutes?|mins?|hours?|hrs?)(?![a-z])";
const leadingInterval = new RegExp(`^${intervalPhrase}`, "i");
const trailingInterval = new RegExp(`(?:^|\\s+)${intervalPhrase}[.!]?$`, "i");
// "every minutes" is not a request, but "every hour" is.
const interval = new RegExp(
  `^every\\s+(?:\\d{1,4}\\s*(?:minutes?|mins?|hours?|hrs?)|minute|hour)(?![a-z])`,
  "i",
);
const watch = new RegExp(
  `^(?:(${intervalPhrase})\\s*[,:]?\\s*)?watch\\s+(?:(?:the|this)\\s+(?:page|feed)\\s+(?:at\\s+)?)?(<https?://[^>\\s]+>|https?://\\S+)`,
  "i",
);
const defaultWatchMinutes = 60;
const defaultWatchPrompt = "Tell me what changed.";
const intervalHelp = `Carl can repeat a task as often as every ${String(minIntervalMinutes)} minutes and as rarely as every ${String(maxIntervalMinutes / 60)} hours.`;
const watchHelp =
  "Give a public HTTPS address without a user name or password, up to 2,000 characters.";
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
  if (!isRepeating(rule)) return { error: "Only recurring schedules can have an end date." };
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
    watch.test(command) ||
    interval.test(command) ||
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

function readInterval(count: string | undefined, unit: string): number | undefined {
  const minutes = Number(count ?? 1) * (unit.toLowerCase().startsWith("h") ? 60 : 1);
  return minutes >= minIntervalMinutes && minutes <= maxIntervalMinutes ? minutes : undefined;
}

/** Reads a clock rule without a task, end date or model. */
export function parseScheduleTiming(
  value: string,
  now: number,
  tz: string,
): { rule: Extract<ScheduleRule, { kind: "once" | "weekly" | "interval" }> } | { error: string } {
  const command = value.trim();
  const timingHelp =
    "Give only the time, such as `tomorrow at 9am`, `every Friday at 16:00` or `every 30 minutes`. Use a separate command to change the end date or model.";
  if (interval.test(command)) {
    const [head = "", count, unit = "minute"] = leadingInterval.exec(command) ?? [];
    if (!/^\.?$/.test(command.slice(head.length).trim())) return { error: timingHelp };
    const minutes = readInterval(count, unit);
    return minutes === undefined
      ? { error: intervalHelp }
      : { rule: { kind: "interval", minutes } };
  }
  const recurrence = readRecurrence(command);
  const full = `remind me ${command}`;
  const head = recurrence ? null : reminderHead.exec(full);
  const parsed = readTime(recurrence?.tail ?? (head ? full.slice(head[0].length) : ""));
  if (!parsed || parsed.rest || (parsed.separator && parsed.separator !== "."))
    return { error: timingHelp };
  const { time } = parsed;
  if (recurrence) return { rule: { kind: "weekly", days: recurrence.days, time } };
  const date = oneOffDate(head?.[1]?.toLowerCase(), time, now, tz);
  return date
    ? { rule: { kind: "once", date, time } }
    : { error: "Choose a future day and time, such as `tomorrow at 9am`." };
}

export function reminderPrompt(creator: string, task: string): string {
  return `Remind <@${creator}> to ${task}${task.endsWith(".") ? "" : "."}`;
}

/** The task of a repeating schedule: an optional model and end date, then the request text. */
function readRepeating(
  rule: ScheduleRule,
  value: string,
  choices: readonly ModelSpec[],
  now: number,
  tz: string,
  fallback?: string,
): Exclude<ParseResult, undefined> {
  const selection = readModel(value.trim().replace(/^[,:]\s*/, ""), choices);
  if ("error" in selection) return selection;
  const { model, rest } = selection;
  const clause = readEndClause(rest, choices);
  if (clause && "error" in clause) return clause;
  if (model && clause?.model) return { error: "Choose one model for this schedule." };
  if (!clause && dateLikeUntil.test(rest)) return { error: endDateHelp };
  const end = clause && parseScheduleEndDate(clause.date, rule, now, tz);
  if (end && "error" in end) return end;
  const pinned = model ?? clause?.model;
  const prompt =
    (clause ? clause.prompt : rest)
      .replace(/^(?:(?:and|then)(?:\s+|$))?(?:to(?:\s+|$))?/i, "")
      .trim() || fallback;
  return prompt && schedulePrompt.safeParse(prompt).success
    ? { rule, prompt, ...end, ...(pinned && { model: pinned }) }
    : { error: promptHelp };
}

function readWatch(
  command: string,
  choices: readonly ModelSpec[],
  now: number,
  tz: string,
): Exclude<ParseResult, undefined> {
  const [head = "", leading, leadingCount, leadingUnit, raw = ""] = watch.exec(command) ?? [];
  // Slack sends links as <url> or <url|label>, with &, < and > escaped.
  const address = decodeSlackMessage(
    raw.startsWith("<") ? (raw.slice(1, -1).split("|")[0] ?? "") : raw.replace(/[.,;:!?)\]]+$/, ""),
  );
  let url: string;
  try {
    url = checkOutboundUrl(address, { allowPrivate: false }).href;
  } catch {
    return { error: watchHelp };
  }
  let tail = command.slice(head.length).trim();
  let count = leadingCount;
  let unit = leading ? leadingUnit : undefined;
  if (!unit) {
    const afterUrl = leadingInterval.exec(tail);
    const found = afterUrl ?? trailingInterval.exec(tail);
    if (found) {
      [, count, unit] = found;
      tail = afterUrl ? tail.slice(found[0].length) : tail.slice(0, found.index);
    }
  }
  const minutes = unit ? readInterval(count, unit) : defaultWatchMinutes;
  if (minutes === undefined) return { error: intervalHelp };
  const rule = scheduleRule.safeParse({ kind: "watch", url, minutes });
  return rule.success
    ? readRepeating(rule.data, tail, choices, now, tz, defaultWatchPrompt)
    : { error: watchHelp };
}

export function parseSchedule(
  text: string,
  creator: string,
  now: number,
  tz: string,
  choices: readonly ModelSpec[] = [],
): ParseResult {
  const command = chatCommand(text);
  if (watch.test(command)) return readWatch(command, choices, now, tz);
  if (interval.test(command)) {
    const [head = "", count, unit = "minute"] = leadingInterval.exec(command) ?? [];
    const minutes = readInterval(count, unit);
    if (minutes === undefined) return { error: intervalHelp };
    const rest = command.slice(head.length);
    return readRepeating({ kind: "interval", minutes }, rest, choices, now, tz);
  }
  if (slackMessage.test(command)) return readSlackMessage(command, choices);
  if (github.test(command)) return readGitHub(command, choices);
  if (webhook.test(command)) {
    return readTriggeredPrompt({ kind: "webhook" }, command.replace(webhook, ""), choices);
  }
  const head = reminderHead.exec(command);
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
    const prompt = reminderPrompt(creator, action);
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
