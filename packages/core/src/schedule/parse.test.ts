import { describe, expect, it } from "vitest";
import { parseSchedule, parseScheduleTiming } from "./parse.js";

const now = Date.parse("2026-12-07T12:00:00Z");
const creator = "U123";
const parse = (text: string) => parseSchedule(text, creator, now, "Europe/London");
const opus = { provider: "anthropic", id: "claude-opus-5-5" } as const;
const sol = { provider: "openai", id: "gpt-6.1-sol" } as const;
const choices = [opus, sol];
const parseWithModels = (text: string) =>
  parseSchedule(text, creator, now, "Europe/London", choices);

describe("parseScheduleTiming", () => {
  const timing = (text: string) => parseScheduleTiming(text, now, "Europe/London");

  it.each([
    ["tomorrow at 9am", { kind: "once", date: "2026-12-08", time: "09:00" }],
    ["at noon", { kind: "once", date: "2026-12-08", time: "12:00" }],
    ["on Friday at 4pm", { kind: "once", date: "2026-12-11", time: "16:00" }],
    ["EVERY Friday AT 16:00", { kind: "weekly", days: [5], time: "16:00" }],
    ["every Monday and Friday at noon.", { kind: "weekly", days: [1, 5], time: "12:00" }],
    ["every 30 minutes", { kind: "interval", minutes: 30 }],
    ["every hour", { kind: "interval", minutes: 60 }],
  ])("reads %s without a prompt", (text, rule) => {
    expect(timing(text)).toEqual({ rule });
  });

  it.each([
    "every Friday at 16:00 until Jan 31",
    "every Friday at 16:00: post a digest",
    "every Monday at 9 with model=example",
    "every 30 minutes with example",
    "every 30 minutes and post a summary",
    "every 30 minutes until Jan 31",
    "tomorrow at 9am to send the invoice",
    "tomorrow at 9am with model=example",
    "watch https://example.com",
    "on webhook",
  ])("rejects extra text or event triggers in %s", (text) => {
    const result = timing(text);
    expect("error" in result && result.error).toContain("Give only the time");
  });

  it("gives specific errors for an out-of-range interval and a past time today", () => {
    const interval = timing("every 2 minutes");
    const past = timing("today at 9am");
    expect("error" in interval && interval.error).toContain("5 minutes");
    expect("error" in past && past.error).toContain("future day");
  });
});

describe("parseSchedule", () => {
  it.each([
    ["every Monday at 9 with claude-opus-5-5 post a summary", opus],
    ["every Monday at 9, with claude-opus-5-5 post a summary", opus],
    ["every Monday at 9 with openai:gpt-6.1-sol, post a summary", sol],
    ["every Monday at 9 with gpt-6.1-sol. post a summary", sol],
    ['on github issue opened in acme/api label "bug" with gpt-6.1-sol: post a summary', sol],
    ['on message "deploy failed" in <#C123> with gpt-6.1-sol: post a summary', sol],
    ["on webhook with model=anthropic:claude-opus-5-5: post a summary", opus],
    ["on webhook, with claude-opus-5-5 post a summary", opus],
  ])("reads a model in %s", (text, model) => {
    expect(parseWithModels(text)).toMatchObject({ model, prompt: "post a summary" });
  });

  it.each(["with claude-opus-5-5 until Jan 31: post", "until Jan 31 with claude-opus-5-5: post"])(
    "reads both an end date and a model in %s",
    (tail) => {
      expect(parseWithModels(`every Monday at 9 ${tail}`)).toMatchObject({
        model: opus,
        prompt: "post",
        endAt: Date.parse("2027-02-01T00:00Z"),
      });
    },
  );

  it("preserves the colon in an OpenRouter model ID", () => {
    const free = { provider: "openrouter", id: "google/gemma-4-31b-it:free" } as const;
    expect(
      parseSchedule(`on webhook, with ${free.id}: summarize`, creator, now, "UTC", [free]),
    ).toMatchObject({ model: free, prompt: "summarize" });
  });

  it("reads a reminder's model before its action", () => {
    expect(
      parseWithModels("remind me tomorrow at 9 with gpt-6.1-sol to post a summary"),
    ).toMatchObject({
      model: sol,
      prompt: "Remind <@U123> to post a summary.",
    });
  });

  it.each([
    "with the team, review the report",
    "with gpt-6.1-sol-extra review the report",
    "review with gpt-6.1-sol",
  ])("keeps ordinary prompt text %s", (prompt) => {
    expect(parseWithModels(`every Monday at 9, ${prompt}`)).toEqual({
      prompt,
      rule: { kind: "weekly", days: [1], time: "09:00" },
    });
  });

  it("keeps ordinary text beginning with 'with' after an end date", () => {
    expect(
      parseWithModels("every Monday at 9 until Jan 31 with the team, review the report"),
    ).toEqual({
      prompt: "with the team, review the report",
      rule: { kind: "weekly", days: [1], time: "09:00" },
      endAt: Date.parse("2027-02-01T00:00Z"),
    });
  });

  it("lists allowed IDs when an explicit model is unavailable", () => {
    const result = parseWithModels("every Monday at 9 with model=gpt-unknown post a summary");
    expect(result).toHaveProperty(
      "error",
      "That model isn't available in this workspace. Try one of these IDs: anthropic:claude-opus-5-5, openai:gpt-6.1-sol.",
    );
  });

  it("asks for a provider when an ID matches two models", () => {
    const other = { ...opus, provider: "openrouter" } as const;
    expect(
      parseSchedule("on webhook with claude-opus-5-5 summarize", creator, now, "UTC", [
        opus,
        other,
      ]),
    ).toHaveProperty(
      "error",
      "That model ID matches multiple providers. Use one of these IDs: anthropic:claude-opus-5-5, openrouter:claude-opus-5-5.",
    );
  });
  it.each([
    ["<@UCARL> remind me at 3pm to send the invoice", "2026-12-07", "15:00"],
    ["REMIND ME AT 15:30 TO send the invoice", "2026-12-07", "15:30"],
    ["remind me tomorrow at 9am to send the invoice", "2026-12-08", "09:00"],
    ["remind me on Friday at 10 to send the invoice", "2026-12-11", "10:00"],
    ["remind me today at 17 to send the invoice", "2026-12-07", "17:00"],
    ["remind me at 9.30pm to send the invoice.", "2026-12-07", "21:30"],
    ["remind me at 3pm. to send the invoice", "2026-12-07", "15:00"],
    ["remind me at 3pm, to send the invoice", "2026-12-07", "15:00"],
    ["remind me at noon to send the invoice", "2026-12-08", "12:00"],
    ["remind me at midnight to send the invoice", "2026-12-08", "00:00"],
    ["remind me on Monday at 9 to send the invoice", "2026-12-14", "09:00"],
    ["remind me on Monday at 12 pm to send the invoice", "2026-12-14", "12:00"],
  ])("parses %s", (text, date, time) => {
    expect(parse(text)).toEqual({
      prompt: "Remind <@U123> to send the invoice.",
      rule: { kind: "once", date, time },
    });
  });

  it.each([
    ["every day at 9 post a summary", [0, 1, 2, 3, 4, 5, 6], "09:00"],
    ["every weekday at 9:30 post a summary", [1, 2, 3, 4, 5], "09:30"],
    ["every Monday at 9 to post a summary", [1], "09:00"],
    ["every Monday 9am: post a summary", [1], "09:00"],
    ["every Monday and Thursday at 17:00, post a summary", [1, 4], "17:00"],
    ["every week on Monday at 9, to post a summary", [1], "09:00"],
    ["EVERY Thursday AND Monday at 12AM post a summary", [1, 4], "00:00"],
    ["every Monday at noon post a summary", [1], "12:00"],
    ["every Monday at 3pm. post a summary", [1], "15:00"],
    ["every Monday at 3pm, post a summary", [1], "15:00"],
  ])("parses %s", (text, days, time) => {
    expect(parse(text)).toEqual({
      prompt: "post a summary",
      rule: { kind: "weekly", days, time },
    });
  });

  it("uses the creator's local date", () => {
    expect(
      parseSchedule(
        "remind me tomorrow at 9 to check in",
        creator,
        Date.parse("2026-12-07T23:30Z"),
        "Asia/Kolkata",
      ),
    ).toMatchObject({
      rule: { date: "2026-12-09", time: "09:00" },
    });
  });

  it.each([
    "remind me",
    "remind me at 9",
    "remind me at 3pm.",
    "remind me at 9 to",
    "remind me at 9:60 to check in",
    "remind me at 0pm to check in",
    "remind me today at 11am to check in",
    "remind me on Someday at 12pm to check in",
    "every Monday",
    "every week on Monday at",
    "every Monday at 9 or 10 post",
    "every day at 24 post",
    "every Monday at sometime post",
    "every weekday at 9, to",
    `every day at 9 ${"x".repeat(2001)}`,
    `remind me at 9 to ${"x".repeat(2000)}`,
  ])("gives help for %s", (text) => {
    const result = parse(text);
    expect(result && "error" in result && result.error).toBeTypeOf("string");
  });

  it.each([
    "summarize this",
    "at 3pm post something",
    "everything looks right",
    "remind Meg",
    "every",
    "Every time I deploy the build fails at step 3",
    "every month at 9 post",
    "every month at sometime post",
    "every Monday or Tuesday at 9 post",
    "every week on sometime at 9 post",
  ])("leaves %s to the normal agent", (text) => {
    expect(parse(text)).toBeUndefined();
  });

  it.each([
    "on webhook summarize the Linear issue",
    "<@UCARL> On Webhook: summarize the Linear issue",
  ])("parses %s as a webhook trigger", (text) => {
    expect(parse(text)).toEqual({
      prompt: "summarize the Linear issue",
      rule: { kind: "webhook" },
    });
  });

  it("keeps the rest of the prompt including line breaks and Slack links", () => {
    const prompt = "post a summary\nand include <https://example.com|the invoice>";
    expect(parse(`every day at 9 to ${prompt}`)).toMatchObject({ prompt });
    expect(parse(`every day at 9 ${"x".repeat(2000)}`)).toMatchObject({ prompt: "x".repeat(2000) });
  });

  it.each(["Jan 31,", "January 31:", "31 Jan 2027,", "January 31, 2027:", "2027-01-31:"])(
    "reads the end date %s before the prompt",
    (date) => {
      expect(parse(`every weekday at 9am until ${date} post a summary`)).toMatchObject({
        prompt: "post a summary",
        endAt: Date.parse("2027-02-01T00:00Z"),
      });
    },
  );

  it.each([",", ":", ".", " to"])("reads an end date after the time comma with %s", (separator) => {
    expect(parse(`every weekday at 9am, until Jan 31${separator} post the bugs`)).toMatchObject({
      prompt: "post the bugs",
      endAt: Date.parse("2027-02-01T00:00Z"),
    });
  });

  it("keeps a longer number after the date comma in the prompt", () => {
    expect(parse("every weekday at 9am until January 31, 20280 bugs need a report")).toMatchObject({
      prompt: "20280 bugs need a report",
      endAt: Date.parse("2027-02-01T00:00Z"),
    });
  });

  it.each([
    ["every weekday at 9am until January 31, 2028 post the bugs", "Use an end date like"],
    ["every weekday at 9am, until Jan 31", "Tell me what to do"],
    ["every day at 23:59 until 2026-12-06, post", "The end date is in the past."],
    ["every Tuesday at midnight until Dec 7: post", "The end date is before the first occurrence."],
    ["every Monday at 9 until Dec 7, post", "The end date is before the first occurrence."],
    [
      "every day at 23:59 until 2028-12-08, post",
      "Choose an end date no more than 2 years from today.",
    ],
    ["every day at 23:59 until 2027-02-29, post", "Use an end date like"],
    ["every day at 23:59 until 31 Feb, post", "Use an end date like"],
    [
      "remind me tomorrow at 9 until Jan 31, to send an invoice",
      "One-off reminders can't have an end date.",
    ],
  ])("rejects %s", (text, error) => {
    const result = parse(text);
    expect(result && "error" in result && result.error).toContain(error);
  });

  it.each([
    ["post a summary until everyone has reported", "post a summary until everyone has reported"],
    [", until Jan 31 is confirmed, use the draft", "until Jan 31 is confirmed, use the draft"],
    ["until further notice, use the draft", "until further notice, use the draft"],
    ["until 5 people respond, keep posting", "until 5 people respond, keep posting"],
  ])("keeps until in the prompt %s", (tail, prompt) => {
    expect(parse(`every day at 9 ${tail}`)).toEqual({
      prompt,
      rule: { kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], time: "09:00" },
    });
  });

  it("keeps until in a reminder action", () => {
    expect(parse("remind me at 3pm to wait until Jan 31")).toMatchObject({
      prompt: "Remind <@U123> to wait until Jan 31.",
    });
  });

  it.each([
    ["2027-03-14T05:30Z", "America/New_York", "March 14", "02:30", "2027-03-15T04:00Z"],
    ["2027-11-07T04:30Z", "America/New_York", "7 November", "01:30", "2027-11-08T05:00Z"],
    ["2018-11-03T12:00Z", "America/Sao_Paulo", "Nov 3", "22:30", "2018-11-04T03:00Z"],
    ["1988-10-29T12:00Z", "America/Goose_Bay", "Oct 29", "22:30", "1988-10-30T04:00Z"],
    ["2026-12-07T23:30Z", "Asia/Kolkata", "Dec 8", "09:00", "2026-12-08T18:30Z"],
    ["2026-12-08T01:00Z", "America/Los_Angeles", "Dec 7", "23:59", "2026-12-08T08:00Z"],
    ["2026-12-07T12:00Z", "UTC", "Feb 29", "09:00", "2028-03-01T00:00Z"],
    ["2026-12-07T12:00Z", "UTC", "2028-12-07", "23:59", "2028-12-08T00:00Z"],
  ])("resolves the bound from %s in %s for %s", (now, tz, date, time, bound) => {
    expect(
      parseSchedule(`every day at ${time} until ${date}: post`, creator, Date.parse(now), tz),
    ).toMatchObject({ endAt: Date.parse(bound) });
  });

  it("rejects a date skipped in the creator's time zone", () => {
    expect(
      parseSchedule(
        "every day at 9 until Dec 30, post",
        creator,
        Date.parse("2011-12-29T08:00Z"),
        "Pacific/Apia",
      ),
    ).toEqual({ error: "That date does not exist in the schedule's time zone." });
  });

  it.each([
    ["on github issue opened in acme/api summarize", "issue_opened", undefined],
    ["<@UCARL> On GitHub issue opened in acme/api label bug: summarize", "issue_opened", "bug"],
    ["on github issue opened in acme/api label bug, summarize", "issue_opened", "bug"],
    [
      'on github issue opened in acme/api label "needs triage" summarize',
      "issue_opened",
      "needs triage",
    ],
    [
      'on github issue opened in acme/api label "needs triage", summarize',
      "issue_opened",
      "needs triage",
    ],
    ["on github issue labeled needs triage in acme/api summarize", "issue_labeled", "needs triage"],
    ["on github pr opened in acme/api, summarize", "pr_opened", undefined],
  ])("parses %s as a GitHub trigger", (command, event, label) => {
    expect(parse(command)).toEqual({
      prompt: "summarize",
      rule: { kind: "github", repo: "acme/api", event, label },
    });
  });

  it.each(["label the issue by area", "label bug reports", 'label "bug: summarize'])(
    "keeps %s as the GitHub schedule prompt",
    (prompt) => {
      expect(parse(`on github issue opened in acme/api ${prompt}`)).toEqual({
        prompt,
        rule: { kind: "github", repo: "acme/api", event: "issue_opened" },
      });
    },
  );

  it.each([
    "on github issue opened in acme: summarize",
    "on github issue opened in acme/../api: summarize",
    "on github pr opened in acme/api",
    "on github issue closed in acme/api: summarize",
  ])("refuses %s", (command) => {
    expect(parse(command)).toHaveProperty("error");
  });

  it.each(["every day 10:30 standup is too long, thoughts?", "every Monday 9am standup runs over"])(
    "leaves chat without `at` alone: %s",
    (text) => {
      expect(parse(text)).toBeUndefined();
    },
  );
});

it("parses Slack message rules and leaves ordinary sentences alone", () => {
  const parse = (command: string) => parseSchedule(command, "U123", 0, "UTC");
  const rule = { kind: "slack", channelId: "C123", keyword: "deploy failed" };
  expect(parse('on message " deploy failed " in <#C123|alerts>: summarize')).toEqual({
    rule,
    prompt: "summarize",
  });
  expect(parse("on message “deploy failed” in <#C123>: summarize")).toEqual({
    rule,
    prompt: "summarize",
  });
  expect(parse("on message deploy failed in <#C123>: summarize")).toEqual({
    rule,
    prompt: "summarize",
  });
  for (const sentence of [
    "on message boards in general, people comment",
    'on message "deploy failed", what should we reply?',
    "on message volume, how busy were we in <#C123|general>?",
  ])
    expect(parse(sentence)).toBeUndefined();
  const invalidChannel = parse("on message deploy failed in #alerts: summarize");
  expect(invalidChannel && "error" in invalidChannel && invalidChannel.error).toContain(
    "channel link",
  );
  for (const keyword of ["x", "x".repeat(81)]) {
    const invalidKeyword = parse(`on message "${keyword}" in <#C123>: summarize`);
    expect(invalidKeyword && "error" in invalidKeyword && invalidKeyword.error).toContain(
      "2 to 80",
    );
  }
});

describe("interval and watch requests", () => {
  it.each([
    ["every 5 minutes check the alerts", 5, "check the alerts"],
    ["every 30 mins: check", 30, "check"],
    ["every 2 hours, post a summary", 120, "post a summary"],
    ["every hour post a summary", 60, "post a summary"],
    ["every 24 hours post", 1440, "post"],
  ])("reads %s", (text, minutes, prompt) => {
    expect(parse(text)).toEqual({ rule: { kind: "interval", minutes }, prompt });
  });

  it.each([
    "every 4 minutes post",
    "every 1 minute post",
    "every minute post",
    "every 25 hours post",
  ])("refuses %s", (text) => {
    expect(parse(text)).toHaveProperty("error", expect.stringContaining("every 5 minutes"));
  });

  it("takes a model and an end date", () => {
    expect(
      parseWithModels("every 10 minutes with claude-opus-5-5 until Jan 31: post"),
    ).toMatchObject({ model: opus, prompt: "post", endAt: Date.parse("2027-02-01T00:00Z") });
  });

  const url = "https://example.com/changelog";
  it.each([
    [`watch ${url} and tell me what changed`, 60, "tell me what changed"],
    [`watch <${url}> and tell me what changed`, 60, "tell me what changed"],
    [`watch <${url}|example.com/changelog>`, 60, "Tell me what changed."],
    [`Watch the page ${url} every 15 minutes and summarize it`, 15, "summarize it"],
    [`watch ${url} and summarize it every 5 minutes.`, 5, "summarize it"],
    [`every 2 hours watch ${url}: list new items`, 120, "list new items"],
    [`watch this feed ${url}, then tell me`, 60, "tell me"],
  ])("reads %s", (text, minutes, prompt) => {
    expect(parse(text)).toEqual({ rule: { kind: "watch", url, minutes }, prompt });
  });

  it("unescapes the query Slack sends", () => {
    expect(parse("watch <https://example.com/a?b=1&amp;c=2>")).toMatchObject({
      rule: { url: "https://example.com/a?b=1&c=2" },
    });
  });

  it.each([
    "watch http://example.com/",
    "watch https://127.0.0.1/",
    "watch https://user:pw@example.com/",
    "watch https://printer.local/status",
  ])("refuses %s", (text) => {
    expect(parse(text)).toHaveProperty("error", expect.stringContaining("public HTTPS"));
  });

  it("refuses a watch faster than every 5 minutes", () => {
    expect(parse(`watch ${url} every 2 minutes`)).toHaveProperty(
      "error",
      expect.stringContaining("every 5 minutes"),
    );
  });

  it.each(["watch out for the deploy", "can you watch https://example.com", "every so often"])(
    "leaves %s as chat",
    (text) => {
      expect(parse(text)).toBeUndefined();
    },
  );
});
