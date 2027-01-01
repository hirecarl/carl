import { z } from "zod";

const dayMs = 86_400_000;
const isoDate = z.iso.date();
const wallTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const scheduleZone = z.string().refine((zone) => {
  if (/^[+-]/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}, "Expected an IANA time zone");

export const githubScheduleEvent = z.enum(["issue_opened", "issue_labeled", "pr_opened"]);
export const githubScheduleRepo = z
  .string()
  .regex(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i)
  .refine((repo) => !repo.endsWith("/.") && !repo.endsWith("/.."));
const slackScheduleRule = z.object({
  kind: z.literal("slack"),
  channelId: z.string().regex(/^C[A-Z0-9]+$/),
  keyword: z.string().trim().min(2).max(80),
});
const githubScheduleRule = z.object({
  kind: z.literal("github"),
  repo: githubScheduleRepo,
  event: githubScheduleEvent,
  label: z.string().trim().min(1).max(100).optional(),
});

/** The shortest and longest interval a schedule or watch can repeat at, in minutes. */
export const minIntervalMinutes = 5;
export const maxIntervalMinutes = 24 * 60;
const intervalMinutes = z.int().min(minIntervalMinutes).max(maxIntervalMinutes);

export const clockScheduleRule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("interval"), minutes: intervalMinutes }),
  z.object({ kind: z.literal("once"), date: isoDate, time: wallTime }),
  z.object({
    kind: z.literal("weekly"),
    days: z.array(z.int().min(0).max(6)).min(1).max(7),
    time: wallTime,
  }),
]);

export const scheduleRule = z.discriminatedUnion("kind", [
  ...clockScheduleRule.options,
  z.object({
    kind: z.literal("watch"),
    url: z.url({ protocol: /^https$/ }).max(2_000),
    minutes: intervalMinutes,
  }),
  z.object({ kind: z.literal("webhook") }),
  githubScheduleRule,
  slackScheduleRule,
]);
export type ScheduleRule = z.infer<typeof scheduleRule>;

function wallFormatter(tz: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: scheduleZone.parse(tz),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

function timeParts(ms: number, format: Intl.DateTimeFormat) {
  const parts = format.formatToParts(ms);
  return (type: Intl.DateTimeFormatPartTypes) => {
    const part = parts.find((part) => part.type === type);
    if (!part) throw new RangeError(`Missing local time field ${type}`);
    return part.value;
  };
}

function wallAt(ms: number, format: Intl.DateTimeFormat) {
  const part = timeParts(ms, format);
  return {
    date: `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`,
    time: `${part("hour")}:${part("minute")}:${part("second")}`,
  };
}

export function localDate(ms: number, tz: string): string {
  return wallAt(ms, wallFormatter(tz)).date;
}

function wallMs(date: string, time: string): number {
  return Date.parse(`${date}T${time}Z`);
}

export function addDays(date: string, days: number): string {
  return new Date(wallMs(date, "00:00") + days * dayMs).toISOString().slice(0, 10);
}

export function weekday(date: string): number {
  return new Date(wallMs(date, "00:00")).getUTCDay();
}

function resolveWall(
  date: string,
  time: string,
  format: Intl.DateTimeFormat,
  dayBoundary = false,
): number {
  const nominal = wallMs(date, time);
  const projected = (ms: number) => {
    const { date, time } = wallAt(ms, format);
    return wallMs(date, time);
  };
  // Sample offsets on either side of a transition, including zones that skip a full day.
  const candidates = [-2, 0, 2]
    .map((days) => nominal + days * dayMs)
    .map((probe) => nominal - (projected(probe) - probe))
    .sort((a, b) => a - b);
  // A rollback after midnight can return to the previous date. In that case use the
  // last crossing into the new day. A repeated hour within the same day adds no crossing.
  const exact = dayBoundary
    ? candidates.findLast(
        (instant) => projected(instant) === nominal && projected(instant - 1_000) < nominal,
      )
    : candidates.find((instant) => projected(instant) === nominal);
  if (exact !== undefined) return exact;

  // Apply the pre-transition offset to land the same distance into the next valid hour.
  const shifted = candidates.find((instant) => projected(instant) > nominal);
  if (shifted === undefined) throw new RangeError("Unable to resolve the local time");
  if (dayBoundary) {
    // If a clock change skips midnight, the date ends at the transition itself.
    const preceding = candidates.findLast(
      (instant) => instant < shifted && projected(instant) < nominal,
    );
    if (preceding === undefined) throw new RangeError("Unable to resolve the end of the local day");
    let before = preceding;
    let after = shifted;
    while (after - before > 1_000) {
      const middle = Math.floor((before + after) / 2_000) * 1_000;
      if (projected(middle) < nominal) before = middle;
      else after = middle;
    }
    return after;
  }
  return shifted;
}

export function zonedToUtc(date: string, time: string, tz: string): number {
  return resolveWall(isoDate.parse(date), wallTime.parse(time), wallFormatter(tz));
}

export function endOfLocalDay(date: string, tz: string): number | undefined {
  const format = wallFormatter(tz);
  const end = resolveWall(addDays(date, 1), "00:00", format, true);
  if (wallAt(end - 1, format).date === date) return end;
}

export function nextFire(
  rule: ScheduleRule,
  tz: string,
  after: number,
  endAt: number | null = null,
): number | undefined {
  // Event schedules have no timer.
  if (rule.kind === "webhook" || rule.kind === "github" || rule.kind === "slack") return;
  if (rule.kind === "interval" || rule.kind === "watch") {
    // Whole multiples of the interval, so fire times stay on whole seconds in every time zone.
    const step = rule.minutes * 60_000;
    const instant = (Math.floor(after / step) + 1) * step;
    return endAt === null || instant < endAt ? instant : undefined;
  }
  const format = wallFormatter(tz);
  if (rule.kind === "once") {
    const instant = resolveWall(rule.date, rule.time, format);
    return instant > after ? instant : undefined;
  }
  const today = wallAt(after, format).date;
  for (let offset = 0; offset <= 7; offset++) {
    const date = addDays(today, offset);
    if (!rule.days.includes(weekday(date))) continue;
    const instant = resolveWall(date, rule.time, format);
    if (instant > after) return endAt === null || instant < endAt ? instant : undefined;
  }
}

const displayDays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const githubEvents = {
  issue_opened: "issue opened",
  issue_labeled: "issue labeled",
  pr_opened: "pull request opened",
};

/** Weekly, interval and watch schedules repeat until paused, deleted or past their end date. */
export function isRepeating(rule: ScheduleRule) {
  return rule.kind === "weekly" || rule.kind === "interval" || rule.kind === "watch";
}

export function describeInterval(minutes: number) {
  if (minutes === 60) return "every hour";
  return minutes % 60 === 0
    ? `every ${String(minutes / 60)} hours`
    : `every ${String(minutes)} minutes`;
}

export function describeSchedule(rule: ScheduleRule): string {
  if (rule.kind === "interval") {
    const every = describeInterval(rule.minutes);
    return `E${every.slice(1)}`;
  }
  if (rule.kind === "watch") return `Watches ${rule.url} ${describeInterval(rule.minutes)}`;
  if (rule.kind === "once") return "One time";
  if (rule.kind === "webhook") return "On webhook";
  if (rule.kind === "slack") return `On Slack message "${rule.keyword}" in #${rule.channelId}`;
  if (rule.kind === "github") {
    const label = rule.label ? ` with label “${rule.label}”` : "";
    return `On GitHub ${githubEvents[rule.event]} in ${rule.repo}${label}`;
  }
  if (rule.days.length === 7) return `Every day at ${rule.time}`;
  if (rule.days.join(",") === "1,2,3,4,5") return `Every weekday at ${rule.time}`;
  return `Every ${rule.days.map((day) => displayDays[day]).join(" and ")} at ${rule.time}`;
}

export function formatLocal(ms: number, tz: string): string {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: scheduleZone.parse(tz),
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const part = timeParts(ms, format);
  return `${part("weekday")} ${part("day")} ${part("month")} ${part("year")}, ${part("hour")}:${part("minute")} ${tz}`;
}

export function formatScheduleEnd(endAt: number, tz: string): string {
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone: scheduleZone.parse(tz),
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(endAt - 1);
  return `${date} ${tz}`;
}
