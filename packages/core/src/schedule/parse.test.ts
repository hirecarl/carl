import { describe, expect, it } from "vitest";
import { parseSchedule } from "./parse.js";

const now = Date.parse("2026-12-07T12:00:00Z");
const creator = "U123";
const parse = (text: string) => parseSchedule(text, creator, now, "Europe/London");

describe("parseSchedule", () => {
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
});
