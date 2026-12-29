import type { MemberId } from "../ids.js";
import type { SkillScope, SkillSummary } from "./skill.js";

export interface SkillList {
  readonly workspace: readonly SkillSummary[];
  readonly personal: readonly SkillSummary[];
}

/** One skill file's text and the names of the skill's other files. */
export interface SkillText {
  readonly text: string;
  readonly files: readonly string[];
}

/** Skills for one task (ADR 0047). `member` is the task's member, so personal skills are theirs. */
export interface SkillSource {
  list(member: MemberId): Promise<SkillList>;
  /** A skill's instructions, or one of its files. Undefined when there is none by that name. */
  load(request: {
    readonly member: MemberId;
    readonly scope: SkillScope;
    readonly name: string;
    readonly file?: string | undefined;
  }): Promise<SkillText | undefined>;
}
