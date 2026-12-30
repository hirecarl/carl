import { expect, it } from "vitest";
import { markdownParts, planStreamWrite, takeMarkdown } from "./stream-plan.js";

const limit = 12_000;
const header = "| Name | Value |\n| :--- | ---: |\n";

it("prefers a blank line over a later line end and keeps the original whitespace", () => {
  const summary = "Summary\n\n" + "a".repeat(9_200) + "\r\n\r\n";
  const rest = "b".repeat(1_000) + "\n" + "c".repeat(2_000);
  expect([...markdownParts(summary + rest)]).toEqual([summary, rest]);
});

it("keeps the summary before a fenced section near the limit", () => {
  const summary = "Summary\n\n" + "a".repeat(9_500) + "\n\n";
  const code = "```text\n" + "x\n".repeat(1_500) + "```";
  expect([...markdownParts(summary + code)]).toEqual([summary, code]);
});

it("uses a line end and treats pipes in prose as ordinary text", () => {
  const line = "a".repeat(10_000) + " | prose\n";
  const rest = "b".repeat(2_500);
  expect([...markdownParts(line + rest)]).toEqual([line, rest]);
});

it("ignores boundaries outside the tail and falls back to a space", () => {
  const first = "Short\n\n" + "a".repeat(10_000) + " ";
  const rest = "b".repeat(2_500);
  expect([...markdownParts(first + rest)]).toEqual([first, rest]);
});

it("does not end a stream early for a pipe in a long line of prose", () => {
  const written = "Short intro\n";
  const prose = "a | " + "b".repeat(limit);
  const end = limit - written.length;
  expect(planStreamWrite(0, 1, written, prose, false)).toMatchObject({
    part: written + prose.slice(0, end),
    rest: prose.slice(end),
    split: true,
  });
});

it("keeps a surrogate pair together at the hard cut", () => {
  const first = "a".repeat(limit - 1);
  expect([...markdownParts(first + "😀xy")]).toEqual([first, "😀xy"]);
  expect(planStreamWrite(0, 1, first, "😀xy", false)).toMatchObject({
    part: first,
    rest: "😀xy",
    split: true,
  });
});

it("leaves text that fits byte for byte unchanged", () => {
  const text = "answer  \r\n\r\n   ~~~js extra\r\nx\r\n~~~\n" + header;
  expect([...markdownParts(text)]).toEqual([text]);
});

it("repeats the table header without taking space from a row", () => {
  const row = "| " + "a".repeat(999) + " | 1 |\n";
  expect([...markdownParts(header + row.repeat(25))]).toEqual([
    header + row.repeat(11),
    header + row.repeat(11),
    header + row.repeat(3),
  ]);
});

it.each([
  ["   ````typescript title=demo", "````", "  `````  ", "```\n"],
  [" ~~~~ js extra", "~~~~", "   ~~~~~ ", "~~~\n"],
])(
  "closes and reopens %s without treating shorter markers as closers",
  (opener, marker, closer, inner) => {
    const line = "x".repeat(999) + "\n";
    const first = opener + "\n" + inner + line.repeat(11);
    const rest = line.repeat(4) + closer;
    expect([...markdownParts(first + rest)]).toEqual([first + marker, opener + "\n" + rest]);
  },
);

it("reserves closing space when a single code line exceeds the limit", () => {
  const opener = "```text\n";
  const closer = "\n```";
  const line = "a".repeat(29_000);
  const parts = [...markdownParts(opener + line + closer)];
  expect(parts.map((part) => part.length)).toEqual([limit, limit, 5_036]);
  expect(parts.map((part) => part.slice(opener.length, -closer.length)).join("")).toBe(line);
});

it("does not turn inline backticks into a closing fence at a hard cut", () => {
  const opener = "```text\n";
  const first = "x".repeat(11_987);
  const rest = "x ```\n" + "y".repeat(1_000) + "\n```";
  expect([...markdownParts(opener + first + rest)]).toEqual([
    opener + first + "\n```",
    opener + rest,
  ]);
});

it("moves a fence opener to the next message when the written line fills the stream", () => {
  const written = "a".repeat(11_997) + "\n";
  const pending = "```typescript\ncode\n```";
  expect(planStreamWrite(0, 1, written, pending, true)).toMatchObject({
    part: written,
    rest: pending,
    split: true,
  });
});

it("makes progress past oversized Markdown formatting", () => {
  const wideHeader = "| " + "name".repeat(3_001) + " |\n| --- |\n";
  const wideFence = "```" + "a".repeat(limit) + "\n";
  for (const text of [
    wideHeader + "| cell |\n".repeat(2_000),
    wideFence + "x\n".repeat(7_000) + "```",
  ]) {
    const parts = [...markdownParts(text)];
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length > 0 && part.length <= limit)).toBe(true);
  }
});

it("consumes source when a repeated info string leaves room for only two characters", () => {
  const opener = "```" + "a".repeat(11_990) + "\n";
  const first = takeMarkdown(opener + "aa" + "x ```literal\n```");
  const second = takeMarkdown(first.rest, { continuation: first.continuation });
  expect(second.part.length).toBeLessThanOrEqual(limit);
  expect(second.rest.length).toBeLessThan(first.rest.length);
});

it("stops accepting text exactly ten minutes from start", () => {
  const written = "```ts\nline";
  expect(planStreamWrite(50, 600_049, written, "x", false)).toMatchObject({
    part: written + "x",
    rest: "",
    split: false,
  });
  expect(planStreamWrite(50, 600_050, written, "x", false)).toMatchObject({
    part: written + "\n```",
    rest: "x",
    continuation: { prefix: "```ts\n" },
    split: true,
  });
});

it("closes and reopens a fence when the stream expires right after a line end", () => {
  const written = "```js\nconst a = 1;\n";
  expect(planStreamWrite(0, 600_000, written, "const b = 2;\n```\n", false)).toMatchObject({
    part: written + "```",
    rest: "const b = 2;\n```\n",
    continuation: { prefix: "```js\n" },
    split: true,
  });
});

it("streams a line that starts with inline code but holds one that may open a fence", () => {
  for (const text of ["`npm test` passed", "``a`` is", "~5 minutes", "```a``` is"]) {
    expect(planStreamWrite(0, 1, "", text, false)).toMatchObject({ part: text, rest: "" });
  }
  for (const text of ["`", "~~", "```", "```ts title=x"]) {
    expect(planStreamWrite(0, 1, "", text, false)).toMatchObject({ part: "", rest: text });
  }
});

it("streams prose that follows a table continued from the message before", () => {
  const row = "| a | " + "x".repeat(990) + " |\n";
  const table = takeMarkdown(header + row.repeat(13), { mode: "append" });
  const { continuation } = table;
  const written = header + table.rest + "\nThen prose.\n";
  const next = { part: written + "This streams", rest: "", split: false };
  expect(takeMarkdown("This streams", { written, continuation, mode: "append" })).toMatchObject(
    next,
  );
});

function streamedParts(text: string, delta: number) {
  const parts: string[] = [];
  let written = "";
  let pending = "";
  let continuation: ReturnType<typeof takeMarkdown>["continuation"];
  for (let start = 0; start <= text.length; start += delta) {
    const mode = start + delta >= text.length ? "finish" : "append";
    pending += text.slice(start, start + delta);
    do {
      const next = takeMarkdown(pending, { written, continuation, mode });
      expect(next.part.startsWith(written)).toBe(true);
      pending = next.rest;
      continuation = next.continuation;
      written = next.part;
      if (!next.split) break;
      parts.push(written);
      written = "";
    } while (pending);
    if (mode === "finish") break;
  }
  expect(pending).toBe("");
  return [...parts, written];
}

it("keeps generated replies within the limit and preserves their source across delta sizes", () => {
  let seed = 1729;
  const next = (max: number) => {
    seed = (Math.imul(1_664_525, seed) + 1_013_904_223) >>> 0;
    return seed % max;
  };
  for (let run = 0; run < 25; run++) {
    const marker = (run % 2 ? "~" : "`").repeat(3 + next(5));
    const opening = marker + "lang title=example\n";
    const body = Array.from({ length: 50 }, () => "😀".repeat(140 + next(400)) + "\n").join("");
    const code = opening + body + marker;
    const rows = Array.from(
      { length: 30 },
      () => "| a | " + "x".repeat(300 + next(450)) + " |\n",
    ).join("");
    const table = header + rows;

    const delta = 1 + next(1_000);
    for (const parts of [[...markdownParts(code)], streamedParts(code, delta)]) {
      expect(parts.length).toBeGreaterThan(2);
      let restored = opening;
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(limit);
        expect(part.startsWith(opening)).toBe(true);
        expect(part.endsWith("\n" + marker)).toBe(true);
        const content = part.slice(opening.length, -marker.length);
        const original = body.slice(restored.length - opening.length);
        restored += original.startsWith(content) ? content : content.slice(0, -1);
      }
      expect(restored + marker).toBe(code);
    }
    for (const parts of [[...markdownParts(table)], streamedParts(table, delta)]) {
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every((part) => part.length <= limit && part.startsWith(header))).toBe(true);
      expect(header + parts.map((part) => part.slice(header.length)).join("")).toBe(table);
    }
  }
});
