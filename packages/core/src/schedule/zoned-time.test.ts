import { describe, expect, it } from "vitest";
import { describeSchedule, formatLocal, nextFire, scheduleRule, zonedToUtc } from "./zoned-time.js";

describe("zonedToUtc", () => {
  it.each([
    ["2026-03-08", "02:30", "America/New_York", "2026-03-08T07:30:00Z"],
    ["2026-11-01", "01:30", "America/New_York", "2026-11-01T05:30:00Z"],
    ["2026-03-29", "01:30", "Europe/London", "2026-03-29T01:30:00Z"],
    ["2026-10-25", "01:30", "Europe/London", "2026-10-25T00:30:00Z"],
    ["2026-12-07", "09:00", "Asia/Kolkata", "2026-12-07T03:30:00Z"],
    ["2026-12-07", "00:00", "UTC", "2026-12-07T00:00:00Z"],
    ["2026-10-04", "02:15", "Australia/Lord_Howe", "2026-10-03T15:45:00Z"],
  ])("resolves %s %s in %s", (date, time, tz, expected) => {
    expect(zonedToUtc(date, time, tz)).toBe(Date.parse(expected));
  });

  it("rejects invalid time zones and offsets", () => {
    expect(() => zonedToUtc("2026-12-07", "09:00", "Nowhere/Land")).toThrow();
    expect(() => zonedToUtc("2026-12-07", "09:00", "+03:00")).toThrow();
  });

  it("formats the local date, wall time and zone", () => {
    expect(formatLocal(Date.parse("2026-06-08T08:00:00Z"), "Europe/London")).toBe(
      "Mon 8 Jun 2026, 09:00 Europe/London",
    );
  });
});

describe("nextFire", () => {
  it("returns a one-off strictly after the cursor", () => {
    const rule = scheduleRule.parse({ kind: "once", date: "2026-12-07", time: "09:00" });
    const fire = Date.parse("2026-12-07T09:00:00Z");
    expect(nextFire(rule, "UTC", fire - 1)).toBe(fire);
    expect(nextFire(rule, "UTC", fire)).toBeUndefined();
    expect(nextFire(rule, "UTC", fire + 1)).toBeUndefined();
  });

  it("changes the UTC time for the same weekly wall time across DST", () => {
    const rule = scheduleRule.parse({ kind: "weekly", days: [1], time: "09:00" });
    const winter = Date.parse("2026-03-23T09:00:00Z");
    expect(nextFire(rule, "Europe/London", winter - 1)).toBe(winter);
    expect(nextFire(rule, "Europe/London", winter)).toBe(Date.parse("2026-03-30T08:00:00Z"));
    expect(nextFire(rule, "Europe/London", Date.parse("2026-10-19T08:00:00Z"))).toBe(
      Date.parse("2026-10-26T09:00:00Z"),
    );
  });

  it("runs a weekly rule only once on the day an hour repeats", () => {
    const rule = scheduleRule.parse({ kind: "weekly", days: [0], time: "01:30" });
    const first = Date.parse("2026-11-01T05:30:00Z");
    expect(nextFire(rule, "America/New_York", first - 1)).toBe(first);
    expect(nextFire(rule, "America/New_York", first)).toBe(Date.parse("2026-11-08T06:30:00Z"));
  });

  it("finds the next enabled weekday from either side of midnight", () => {
    const rule = scheduleRule.parse({ kind: "weekly", days: [1, 4], time: "09:00" });
    const first = Date.parse("2026-12-07T03:30:00Z");
    expect(nextFire(rule, "Asia/Kolkata", first - 1)).toBe(first);
    expect(nextFire(rule, "Asia/Kolkata", first)).toBe(Date.parse("2026-12-10T03:30:00Z"));
  });

  it("rejects malformed rules at the storage boundary", () => {
    expect(
      scheduleRule.safeParse({ kind: "once", date: "2026-02-30", time: "09:00" }).success,
    ).toBe(false);
    expect(scheduleRule.safeParse({ kind: "weekly", days: [], time: "25:00" }).success).toBe(false);
  });

  it("never fires a webhook rule on a timer", () => {
    const rule = scheduleRule.parse({ kind: "webhook" });
    expect(nextFire(rule, "UTC", Date.now())).toBeUndefined();
    expect(describeSchedule(rule)).toBe("On webhook");
  });
});

describe("interval and watch timers", () => {
  const rule = { kind: "interval", minutes: 5 } as const;
  const at = (time: string) => Date.parse(`2026-12-07T${time}Z`);

  it("fires on whole multiples of the interval, strictly later", () => {
    expect(nextFire(rule, "Asia/Kathmandu", at("12:01:30"))).toBe(at("12:05:00"));
    expect(nextFire(rule, "Europe/London", at("12:05:00"))).toBe(at("12:10:00"));
  });

  it("stops at its end", () => {
    expect(nextFire(rule, "UTC", at("12:00:00"), at("12:05:00"))).toBeUndefined();
  });

  it("describes itself", () => {
    expect(describeSchedule(rule)).toBe("Every 5 minutes");
    expect(describeSchedule({ kind: "interval", minutes: 60 })).toBe("Every hour");
    expect(describeSchedule({ kind: "watch", url: "https://example.com/", minutes: 120 })).toBe(
      "Watches https://example.com/ every 2 hours",
    );
  });
});
