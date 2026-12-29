import { z } from "zod";

/**
 * Skill limits (ADR 0047). A skill is one Durable Object SQLite row, which holds at most 2 MB, and
 * a file is read whole into one tool result, so a file's size is also its cost in every later step.
 */
export const skillLimits = {
  /** Characters of a description the model sees on every task. */
  catalogDescription: 160,
  description: 1_024,
  /** Bytes of the instructions, and of each extra file: about 8,000 tokens. */
  fileBytes: 32 * 1024,
  files: 20,
  totalBytes: 256 * 1024,
  /** Characters of instructions a chat request can save, so the approval message can show them all. */
  chatInstructions: 12_000,
  workspaceSkills: 40,
  personalSkills: 20,
  workspaceProposals: 20,
  memberProposals: 5,
  proposalDays: 30,
} as const;

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).byteLength;

/** The file a skill's name, description and instructions come from. */
export const skillFile = "SKILL.md";

/** Words with a meaning after `skill`, so no skill can take them. */
const reserved = new Set(["add", "approve", "delete", "edit", "help", "reject", "review", "run"]);

export const skillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, numbers and single hyphens.")
  .refine((name) => !reserved.has(name), "That name is a skill command. Pick another name.");

export const skillScope = z.enum(["workspace", "personal"]);
export type SkillScope = z.output<typeof skillScope>;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const textFile = z
  .string()
  .refine((text) => !text.includes("\0"), "Skill files must be text.")
  .refine(
    (text) => bytes(text) <= skillLimits.fileBytes,
    `Keep each file to ${String(skillLimits.fileBytes / 1024)} KB or less.`,
  );

export const skillDescription = z
  .string()
  .transform(oneLine)
  .pipe(
    z
      .string()
      .min(1, "Say what the skill does and when to use it.")
      .max(
        skillLimits.description,
        `Keep the description to ${String(skillLimits.description)} characters or fewer.`,
      ),
  );

/** A relative path of plain names, so it can't leave the skill or hide in one. */
const skillPath = z
  .string()
  .max(200)
  .regex(
    /^(?!.*(?:^|\/)\.)[\w. -]+(?:\/[\w. -]+)*$/,
    "Use file names with letters, numbers, spaces, dots, hyphens and underscores.",
  )
  .refine(
    (path) => path.toLowerCase() !== skillFile.toLowerCase(),
    `A skill has one ${skillFile}, at its top level.`,
  );

export const skillFiles = z
  .record(skillPath, textFile)
  .refine(
    (files) => Object.keys(files).length <= skillLimits.files,
    `A skill can have up to ${String(skillLimits.files)} files besides ${skillFile}.`,
  );

export const skillContent = z
  .object({
    name: skillName,
    description: skillDescription,
    instructions: textFile.refine((text) => text.trim() !== "", "Write the skill's instructions."),
    files: skillFiles,
  })
  .refine(
    ({ instructions, files }) =>
      Object.values(files).reduce((sum, text) => sum + bytes(text), bytes(instructions)) <=
      skillLimits.totalBytes,
    `Keep the whole skill to ${String(skillLimits.totalBytes / 1024)} KB or less.`,
  );
export type SkillContent = z.output<typeof skillContent>;

export interface SkillSummary {
  readonly name: string;
  readonly description: string;
}

/** A line of the list the model sees: the name and a short description. */
export function skillLine({ name, description }: SkillSummary) {
  const text = oneLine(description);
  const { catalogDescription: limit } = skillLimits;
  return `- ${name}: ${text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text}`;
}

/** The first problem with an input, in words a member can act on. */
export function skillProblem(error: z.ZodError) {
  return error.issues[0]?.message ?? "That skill isn't valid.";
}
