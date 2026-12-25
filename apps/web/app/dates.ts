// UTC and en-US on the server and in the browser, so both render the same text.
const format = (options: Intl.DateTimeFormatOptions) => {
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options });
  return (value: number | string) => formatter.format(new Date(value));
};

export const shortDay = format({ month: "short", day: "numeric" });
export const fullDay = format({ month: "short", day: "numeric", year: "numeric" });
export const timeOfDay = format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const dayAndTime = format({
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export const monthAndYear = format({ month: "long", year: "numeric" });

/** The month of a `YYYY-MM-DD` date and the eleven before it, newest first, as `YYYY-MM`. */
export function pastYear(date: string) {
  const day = new Date(date);
  return Array.from({ length: 12 }, (_, back) =>
    new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() - back)).toISOString().slice(0, 7),
  );
}
