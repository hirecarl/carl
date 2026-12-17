import { z } from "zod";
import { addDays, localDate, scheduleRule, weekday, zonedToUtc } from "./zoned-time.js";
import type { ScheduleRule } from "./zoned-time.js";

export const schedulePrompt = z.string().min(1).max(2_000);
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const reminder = /^remind\s+me\b/i;
const webhook = /^on\s+webhook\b[,:]?\s*/i;
const github = /^on\s+github\s+(?=(?:issue|pr)\b)/i;
const recurring = /^every\s+(.+?)(?:\s+at\b\s*|$)/i;
const clock = /^(noon|midnight|\d{1,2}(?:[:.]\d{2})?(?:\s*[ap]m)?)(?=\s|,|\.(?:\s|$)|$)/i;
const extraTime = /^(?:and|or)\s+(?:at\s+)?(?:\d|noon\b|midnight\b)/i;
const timeHelp =
  "I couldn't read the time. Try `remind me at 3pm to send the invoice` or `every Monday at 9 post a summary`.";
const promptHelp = "Tell me what to do, in 2,000 characters or fewer.";

export function chatCommand(text: string): string {
  return text.trim().replace(/^<@[A-Z0-9_]+>\s*/i, "");
}

export function isScheduleRequest(command: string): boolean {
  return (
    reminder.test(command) ||
    webhook.test(command) ||
    github.test(command) ||
    readRecurrence(command) !== undefined
  );
}

function readTime(value: string) {
  const token = clock.exec(value)?.[0];
  if (!token) return;
  const rest = value
    .slice(token.length)
    .replace(/^(?:\s*,|\.)/, "")
    .trimStart();
  switch (token.toLowerCase()) {
    case "noon":
      return { time: "12:00", rest };
    case "midnight":
      return { time: "00:00", rest };
  }
  const [, hours, minutes = "00", period] =
    /^(\d{1,2})(?:[:.](\d{2}))?(?:\s*([ap]m))?$/i.exec(token) ?? [];
  const hour = Number(hours);
  if (Number(minutes) > 59 || (period ? hour < 1 || hour > 12 : hour > 23)) return;
  const adjusted = period ? (hour % 12) + (period.toLowerCase() === "pm" ? 12 : 0) : hour;
  return { time: `${String(adjusted).padStart(2, "0")}:${minutes}`, rest };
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

type ParseResult = { prompt: string; rule: ScheduleRule } | { error: string } | undefined;

function readGitHub(command: string): Exclude<ParseResult, undefined> {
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
  const prompt = rest
    .slice(filter?.[0].length ?? 0)
    .replace(/^\s*[,:]?\s*/, "")
    .trim();
  return schedulePrompt.safeParse(prompt).success
    ? { rule: rule.data, prompt }
    : { error: promptHelp };
}

export function parseSchedule(text: string, creator: string, now: number, tz: string): ParseResult {
  const command = chatCommand(text);
  let rule: ScheduleRule;
  let prompt: string;
  if (reminder.test(command)) {
    const head = /^remind\s+me(?:\s+(today|tomorrow|on\s+\w+))?\s+at\s+/i.exec(command);
    if (!head) return { error: timeHelp };
    const parsed = readTime(command.slice(head[0].length));
    if (!parsed) return { error: timeHelp };
    const { time, rest } = parsed;
    const date = oneOffDate(head[1]?.toLowerCase(), time, now, tz);
    if (!date) return { error: "Choose a future day and time, such as `tomorrow at 9am`." };
    const action = /^to\s+([\s\S]+)$/i.exec(rest)?.[1]?.trim();
    if (!action) return { error: promptHelp };
    prompt = `Remind <@${creator}> to ${action}${action.endsWith(".") ? "" : "."}`;
    rule = { kind: "once", date, time };
  } else if (webhook.test(command)) {
    prompt = command.replace(webhook, "").trim();
    rule = { kind: "webhook" };
  } else if (github.test(command)) {
    return readGitHub(command);
  } else {
    const recurrence = readRecurrence(command);
    if (!recurrence) return;
    const { days, tail } = recurrence;
    const parsed = readTime(tail);
    if (!parsed || extraTime.test(parsed.rest)) return { error: timeHelp };
    const { time, rest } = parsed;
    prompt = rest.replace(/^to(?:\s+|$)/i, "").trim();
    rule = { kind: "weekly", days, time };
  }
  if (!schedulePrompt.safeParse(prompt).success) return { error: promptHelp };
  return { prompt, rule };
}
