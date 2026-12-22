import { expect, it } from "vitest";
import { replySummary } from "./reply-summary.js";

it.each([
  ["Done.", "Done."],
  ["\n# Results\n**Sales** grew in [May](https://example.com).\n\nDetails.", "Sales grew in May."],
  ["Results\n=======\nThe job passed.", "The job passed."],
  ["The job\r\npassed.\r\n\r\nDetails.", "The job passed."],
  ["See <https://example.com|misleading label>.", "See https://example.com."],
  ["Set user_id and org_id on 5*3*2 rows.", "Set user_id and org_id on 5*3*2 rows."],
  ["**Two** _new_ `deploys`, one ~~failed~~ passed.", "Two new deploys, one failed passed."],
  ["**Daily sales**\n\nSales rose 5%.", "Sales rose 5%."],
  ["**The deploy passed.**\n\nDetails.", "The deploy passed."],
  ["**Sales** rose and **costs**", "Sales rose and costs"],
  ["---\nSales rose 5%.", "Sales rose 5%."],
  ["Here are the results:\n\n- One", undefined],
  ["# Results", undefined],
  ["- An item\n- Another item", undefined],
  ["1. An item", undefined],
  ["| Name | Count |\n| --- | --- |", undefined],
  ["Name | Count\n--- | ---", undefined],
  ["```js\nconsole.log(1)\n```", undefined],
  ["    console.log(1)", undefined],
  ["", undefined],
])("extracts prose from %j", (reply, expected) => {
  expect(replySummary(reply)).toBe(expected);
});

it("prefers a sentence boundary and falls back to a word boundary", () => {
  const opening = "The nightly job passed on every one of the regions.";
  expect(replySummary(`${opening} ${"More details ".repeat(30)}`)).toBe(opening);
  expect(replySummary(`Revenue vs. last week rose ${"and rose ".repeat(40)}`)).toMatch(/rose…$/u);
  expect(replySummary(`${"売上".repeat(30)}。${"詳細".repeat(200)}`)).toBe(
    `${"売上".repeat(30)}。`,
  );
  expect(replySummary("word ".repeat(80))).toBe(`${"word ".repeat(59)}word…`);
  expect(replySummary("x".repeat(301))).toBeUndefined();
});
