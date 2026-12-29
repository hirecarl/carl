import { chatCommand } from "../schedule/parse.js";
import { skillName } from "./skill.js";

/** One member of a union per kind, so a check of `kind` narrows it. */
type Command<Kind extends string, Target> = Kind extends string
  ? { readonly kind: Kind } & Readonly<Target>
  : never;

export type SkillCommand =
  | { readonly kind: "list" }
  | Command<"show" | "run" | "delete" | "add", { name: string }>
  | Command<"review" | "approve" | "reject", { id: string }>;

/**
 * Carl's exact skill commands. Anything else, such as "skills we need to hire for", is an ordinary
 * request. Names are matched in lowercase, because phones capitalize the first letter.
 */
export function parseSkillCommand(text: string): SkillCommand | undefined {
  const command = chatCommand(text);
  if (/^skills$/i.test(command)) return { kind: "list" };
  const run = /^skill\s+run\s+(\S+)(?:\s+[\s\S]*)?$/i.exec(command);
  if (run) {
    const name = skillName.safeParse(run[1]?.toLowerCase());
    return name.success ? { kind: "run", name: name.data } : undefined;
  }
  const match = /^skill\s+(?:(delete|add|review|approve|reject)\s+)?(\S+)$/i.exec(command);
  const target = match?.[2]?.toLowerCase();
  if (!target) return;
  const action = match?.[1]?.toLowerCase();
  if (action === "review" || action === "approve" || action === "reject") {
    return /^[a-z2-7]{6}$/.test(target) ? { kind: action, id: target } : undefined;
  }
  const name = skillName.safeParse(target);
  if (!name.success) return;
  return { kind: action === "delete" || action === "add" ? action : "show", name: name.data };
}
