import { skillContent, skillFile, skillProblem } from "./skill.js";
import type { SkillContent } from "./skill.js";

type Parsed = { readonly skill: SkillContent } | { readonly error: string };

function unquoted(value: string) {
  const text = value.trim();
  if (/^".*"$/s.test(text)) return text.slice(1, -1).replace(/\\(["\\])/g, "$1");
  if (/^'.*'$/s.test(text)) return text.slice(1, -1).replaceAll("''", "'");
  return text;
}

/**
 * The top-level text values of a SKILL.md header. It reads the YAML that skills use in practice,
 * plain, quoted and block text, and ignores the rest: Carl uses only the name and description, so
 * a header field such as `allowed-tools` never has an effect.
 */
function header(lines: readonly string[]) {
  const values = new Map<string, string>();
  let key: string | undefined;
  for (const line of lines) {
    const match = /^([A-Za-z][\w-]*):(?:\s+(.*)|\s*)$/.exec(line);
    if (match) {
      key = match[1]?.toLowerCase();
      const value = match[2] ?? "";
      if (key) values.set(key, /^[>|][+-]?\d?\s*$/.test(value) ? "" : value);
    } else if (key && (/^\s/.test(line) || line === "")) {
      values.set(key, `${values.get(key) ?? ""} ${line.trim()}`);
    } else key = undefined;
  }
  return (name: string) => unquoted(values.get(name) ?? "");
}

/** `Weekly Report` and `weekly_report` as a skill name. */
function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** A skill from a SKILL.md file's text and the files next to it, by path. */
export function parseSkillFile(text: string, files: Readonly<Record<string, string>> = {}): Parsed {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
  const end =
    lines[0]?.trimEnd() === "---"
      ? lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---")
      : -1;
  if (end < 0) {
    return {
      error: `Start ${skillFile} with a header: a line with ---, name: and description: lines, then --- again.`,
    };
  }
  const value = header(lines.slice(1, end));
  const parsed = skillContent.safeParse({
    name: slug(value("name")),
    description: value("description"),
    instructions: lines
      .slice(end + 1)
      .join("\n")
      .trim(),
    files,
  });
  return parsed.success ? { skill: parsed.data } : { error: skillProblem(parsed.error) };
}
