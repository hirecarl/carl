import { expect, it } from "vitest";
import { parseSkillCommand } from "./skill-command.js";
import { parseSkillFile } from "./skill-file.js";
import { skillContent, skillLimits, skillLine } from "./skill.js";

const file = (header: string, body = "Do the work.") => `---\n${header}\n---\n\n${body}\n`;
const valid = {
  name: "weekly-report",
  description: "Writes the weekly report.",
  instructions: "Do the work.",
  files: {},
};

it("reads the name, description and instructions of a SKILL.md", () => {
  expect(
    parseSkillFile(file("name: weekly-report\ndescription: Writes the weekly report."), {
      "references/tone.md": "Plain words.",
    }),
  ).toEqual({ skill: { ...valid, files: { "references/tone.md": "Plain words." } } });
});

it.each([
  ['name: "Weekly Report"\ndescription: "Says \\"hi\\": always"', 'Says "hi": always'],
  ["name: weekly_report\ndescription: 'It''s weekly'", "It's weekly"],
  ["name: weekly-report\ndescription: >-\n  First line\n  second line", "First line second line"],
  ["name: weekly-report\ndescription: |\n  One # two\n\n  three", "One # two three"],
  [
    "name: weekly-report\nallowed-tools:\n  - Bash\nmetadata:\n  description: nested\ndescription: Real",
    "Real",
  ],
])("reads the header %j", (header, description) => {
  expect(parseSkillFile(file(header))).toEqual({ skill: { ...valid, description } });
});

it("reads files with Windows line endings and a byte order mark", () => {
  const text = `\uFEFF${file("name: a\ndescription: b", "One\nTwo").replaceAll("\n", "\r\n")}`;
  expect(parseSkillFile(text)).toMatchObject({ skill: { name: "a", instructions: "One\nTwo" } });
});

it.each([
  ["no header", "Do the work.", "Start SKILL.md with a header"],
  ["an unclosed header", "---\nname: a\n", "Start SKILL.md with a header"],
  ["no description", file("name: a"), "Say what the skill does"],
  ["no instructions", file("name: a\ndescription: b", ""), "Write the skill's instructions."],
  ["a command's name", file("name: Delete\ndescription: b"), "That name is a skill command"],
])("refuses a SKILL.md with %s", (_, text, error) => {
  expect(parseSkillFile(text)).toMatchObject({ error: expect.stringContaining(error) as string });
});

it.each([
  "../secret.md",
  "/etc/passwd",
  "a//b.md",
  ".env",
  "a/.git/config",
  "SKILL.md",
  "skill.md",
])("refuses the file path %s", (path) => {
  expect(skillContent.safeParse({ ...valid, files: { [path]: "x" } }).success).toBe(false);
});

it("limits a file, the number of files and the whole skill in bytes", () => {
  const { fileBytes, files, totalBytes } = skillLimits;
  const many = (count: number, text: string) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${String(i)}.md`, text]));
  const ok = (skill: object) => skillContent.safeParse({ ...valid, ...skill }).success;
  expect(ok({ instructions: "a".repeat(fileBytes) })).toBe(true);
  expect(ok({ instructions: "é".repeat(fileBytes / 2 + 1) })).toBe(false);
  expect(ok({ files: many(files, "x") })).toBe(true);
  expect(ok({ files: many(files + 1, "x") })).toBe(false);
  expect(ok({ files: many(totalBytes / fileBytes, "a".repeat(fileBytes)) })).toBe(false);
  expect(ok({ files: { "a.bin": "a\0b" } })).toBe(false);
});

it("keeps a skill's line in the list short and on one line", () => {
  const line = skillLine({ name: "a", description: `One\n- fake: ${"x".repeat(1_000)}` });
  expect(line).not.toContain("\n");
  expect(line.length).toBeLessThanOrEqual("- a: ".length + skillLimits.catalogDescription);
});

it.each([
  ["skills", { kind: "list" }],
  ["<@U1> Skills", { kind: "list" }],
  ["skill weekly-report", { kind: "show", name: "weekly-report" }],
  ["Skill Delete Weekly-Report", { kind: "delete", name: "weekly-report" }],
  ["skill add weekly-report", { kind: "add", name: "weekly-report" }],
  ["skill run weekly-report", { kind: "run", name: "weekly-report" }],
  ["skill run weekly-report for\nthe sales team", { kind: "run", name: "weekly-report" }],
  ["skill review abc234", { kind: "review", id: "abc234" }],
  ["skill approve abc234", { kind: "approve", id: "abc234" }],
  ["skill reject abc234", { kind: "reject", id: "abc234" }],
])("parses %j", (text, command) => {
  expect(parseSkillCommand(text)).toEqual(command);
});

it.each([
  "skills we need to hire for",
  "skill delete the old report",
  "skill delete",
  "skill approve everything!",
  "skill run",
  "what skill should I learn?",
])("leaves %j as an ordinary request", (text) => {
  expect(parseSkillCommand(text)).toBeUndefined();
});
