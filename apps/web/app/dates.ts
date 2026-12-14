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
