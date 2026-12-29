import {
  memberId,
  orgId,
  skillContent,
  skillDescription,
  skillLimits,
  skillName,
  skillProblem,
  skillScope,
  workspaceId,
} from "@carl/core";
import type { Logger, MemberId, OrgId, SkillContent, SkillScope } from "@carl/core";
import { escapeSlack } from "@carl/slack";
import { z } from "zod";
import { shortId } from "./short-id.js";
import { starterSkills } from "./starter-skills.js";
import { errorCode } from "./wiring/config.js";
import type { RecordSetting } from "./workspace-audit.js";
import { clearWorkspaceHistory } from "./workspace-history.js";

const proposalMs = skillLimits.proposalDays * 86_400_000;
const proposalId = z.string().regex(/^[a-z2-7]{6}$/);

/** Who asks. The member comes from Slack or a checked dashboard session, never from the model. */
export const skillActor = z.object({ workspaceId, orgId: orgId.optional(), memberId });
export type SkillActor = z.input<typeof skillActor>;

export const savedSkill = z.object({ scope: skillScope, name: skillName });
export const skillTarget = z.union([savedSkill, z.object({ proposal: proposalId })]);

/** Fields are checked with the skill's own rules in `change`, so a member hears what to fix. */
const draft = z.object({
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  /** Omitted to keep the files the skill has. */
  files: z.record(z.string(), z.string()).optional(),
});
export const skillChange = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("save"),
    scope: skillScope,
    skill: draft,
    /** Refuse instead of replacing a skill that has this name. */
    create: z.boolean().optional(),
    /** The request had read text from other people or services before the skill was written. */
    outside: z.boolean().optional(),
  }),
  savedSkill.extend({ kind: z.literal("delete") }),
  /** Copies a skill from Carl's starter library. */
  savedSkill.extend({ kind: z.literal("add") }),
  z.object({ kind: z.enum(["approve", "reject"]), id: proposalId }),
]);
export type SkillChange = z.input<typeof skillChange>;

export interface SkillResult {
  readonly ok: boolean;
  readonly text: string;
}

const time = z.int().nonnegative();
const summaryRow = z.object({ name: skillName, description: skillDescription });
const listRow = summaryRow.extend({ updatedBy: memberId, updatedAt: time });
const body = skillContent.shape;
const contentColumn = z
  .string()
  .transform((value): unknown => JSON.parse(value))
  .pipe(z.object({ instructions: body.instructions, files: body.files }));
const fullRow = listRow.extend({ content: contentColumn });
const proposalRow = summaryRow.extend({
  id: proposalId,
  proposedBy: memberId,
  outside: z.int().transform(Boolean),
  createdAt: time,
});
const fullProposalRow = proposalRow.extend({ content: contentColumn });

interface SkillServices {
  readonly storage: DurableObjectStorage;
  readonly isAdmin: (member: MemberId) => Promise<boolean>;
  /** The admins who hear about a proposal. */
  readonly admins: () => Promise<readonly MemberId[]>;
  readonly notify: (member: MemberId, text: string) => Promise<void>;
  readonly audit: RecordSetting;
  readonly logger: Pick<Logger, "warn">;
  readonly now?: () => number;
}

type Actor = z.output<typeof skillActor>;
const clearedKey = (account: string) => `skills:cleared-at:${account}`;
const accountOf = (org: OrgId | undefined) => (org === undefined ? "selfhost" : `hosted:${org}`);
const refused = (text: string): SkillResult => ({ ok: false, text });
const done = (text: string): SkillResult => ({ ok: true, text });
const adminsOnly = "Only workspace admins and owners can do that.";

/**
 * A workspace's skills (ADR 0047). Every rule on who may see or change one is here, because chat
 * commands, model tools and the dashboard all end here.
 *
 * `owner` is empty for a workspace skill and the member's ID for a personal one. Every read of a
 * personal skill is by the asking member's own ID, so no caller, an admin included, can name
 * another owner.
 */
export class WorkspaceSkills {
  private readonly now: () => number;

  constructor(private readonly services: SkillServices) {
    this.now = services.now ?? Date.now;
    services.storage.sql.exec(`CREATE TABLE IF NOT EXISTS skills (
      account TEXT NOT NULL,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      content TEXT NOT NULL,
      PRIMARY KEY (account, owner, name)
    )`);
    services.storage.sql.exec(`CREATE TABLE IF NOT EXISTS skill_proposals (
      id TEXT PRIMARY KEY NOT NULL,
      account TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      proposed_by TEXT NOT NULL,
      outside INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      content TEXT NOT NULL
    )`);
  }

  /** Names and descriptions for one member's task: the workspace's skills and their own. */
  catalog({ orgId: org, memberId: member }: Actor) {
    const account = accountOf(org);
    return { workspace: this.summaries(account, ""), personal: this.summaries(account, member) };
  }

  /** One file's text for a task. */
  load(actor: Actor, target: z.output<typeof savedSkill>, file?: string) {
    const skill = this.read(actor, target);
    if (!skill) return;
    const { instructions, files } = skill.content;
    const text = file === undefined ? instructions : Object.hasOwn(files, file) && files[file];
    if (text === undefined || text === false) return;
    return { text, files: Object.keys(files) };
  }

  /** What a member may see: every workspace skill, their own, and proposals they can act on. */
  async overview(actor: Actor) {
    const account = accountOf(actor.orgId);
    const admin = await this.services.isAdmin(actor.memberId);
    return {
      admin,
      workspace: this.list(account, ""),
      personal: this.list(account, actor.memberId),
      proposals: this.proposals(account).filter(
        ({ proposedBy }) => admin || proposedBy === actor.memberId,
      ),
      starters: starterSkills.map(({ name, description }) => ({ name, description })),
    };
  }

  /** A whole skill or proposal. A proposal is for its author and the admins who review it. */
  async view(actor: Actor, target: z.output<typeof skillTarget>) {
    if (!("proposal" in target)) {
      const skill = this.read(actor, target);
      if (!skill) return;
      const { content, ...row } = skill;
      return { ...row, ...content, scope: target.scope };
    }
    const row = this.proposal(accountOf(actor.orgId), target.proposal);
    if (!row) return;
    if (row.proposedBy !== actor.memberId && !(await this.services.isAdmin(actor.memberId))) return;
    const { content, ...proposal } = row;
    const replaces = this.read(actor, { scope: "workspace", name: row.name }) !== undefined;
    return { ...proposal, ...content, replaces };
  }

  async change(actor: Actor, change: z.output<typeof skillChange>): Promise<SkillResult> {
    switch (change.kind) {
      case "save":
        return this.save(actor, change);
      case "add": {
        const skill = starterSkills.find(({ name }) => name === change.name);
        if (!skill) return refused(`There is no starter skill named \`${change.name}\`.`);
        const { scope } = change;
        return this.save(actor, { scope, skill: { files: {}, ...skill }, create: true });
      }
      case "delete":
        return this.remove(actor, change);
      case "approve":
      case "reject":
        return this.decide(actor, change);
    }
  }

  /** Deletes proposals nobody decided in time. */
  cleanup() {
    this.services.storage.sql.exec(
      "DELETE FROM skill_proposals WHERE created_at <= ?",
      this.now() - proposalMs,
    );
  }

  /** The workspace removed Carl. A late retry keeps what a new install saved. */
  clear(org: OrgId | undefined, reinstalledAt?: number) {
    const { storage } = this.services;
    const account = accountOf(org);
    clearWorkspaceHistory(storage, clearedKey(account), this.now(), reinstalledAt, (until) => {
      storage.sql.exec("DELETE FROM skills WHERE account = ? AND updated_at <= ?", account, until);
      storage.sql.exec(
        "DELETE FROM skill_proposals WHERE account = ? AND created_at <= ?",
        account,
        until,
      );
    });
  }

  private async save(
    actor: Actor,
    {
      scope,
      skill,
      create,
      outside = false,
    }: Omit<Extract<z.output<typeof skillChange>, { kind: "save" }>, "kind">,
  ): Promise<SkillResult> {
    const admin = scope === "personal" || (await this.services.isAdmin(actor.memberId));
    const target = savedSkill.safeParse({ scope, name: skill.name });
    if (!target.success) return refused(skillProblem(target.error));
    const { name } = target.data;
    const current = this.read(actor, target.data);
    if (current && create) {
      return refused(`There is already a ${scope} skill named \`${name}\`. Pick another name.`);
    }
    const files = skill.files ?? current?.content.files ?? {};
    const parsed = skillContent.safeParse({ ...skill, files });
    if (!parsed.success) return refused(skillProblem(parsed.error));
    if (!admin) return this.propose(actor, parsed.data, outside);

    if (!this.write(actor, scope, parsed.data)) return refused(this.full(scope));
    if (scope === "personal") {
      return done(`Saved your personal skill \`${name}\`. Only you can see and use it.`);
    }
    this.record(actor, current ? "changed" : "added", name);
    return done(`Saved the workspace skill \`${name}\`. Everyone here can use it from now on.`);
  }

  private async propose(actor: Actor, skill: SkillContent, outside: boolean) {
    const { sql } = this.services.storage;
    const account = accountOf(actor.orgId);
    const { name, description, instructions, files } = skill;
    const others = this.proposals(account).filter(
      (row) => row.proposedBy !== actor.memberId || row.name !== name,
    );
    const mine = others.filter(({ proposedBy }) => proposedBy === actor.memberId);
    if (mine.length >= skillLimits.memberProposals) {
      return refused("You have the most proposals you can have waiting. Withdraw one first.");
    }
    if (others.length >= skillLimits.workspaceProposals) {
      return refused("Too many skill proposals are waiting. Ask a workspace admin to review them.");
    }
    const id = shortId();
    // A proposal never changes once made, so an admin approves exactly the text they read. A new
    // version replaces the old one under a new ID.
    this.services.storage.transactionSync(() => {
      sql.exec(
        "DELETE FROM skill_proposals WHERE account = ? AND proposed_by = ? AND name = ?",
        account,
        actor.memberId,
        name,
      );
      sql.exec(
        `INSERT INTO skill_proposals
          (id, account, name, description, proposed_by, outside, created_at, content)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        account,
        name,
        description,
        actor.memberId,
        Number(outside),
        this.now(),
        JSON.stringify({ instructions, files }),
      );
    });
    this.record(actor, "proposed", name);
    await this.tellAdmins(
      actor.memberId,
      `<@${actor.memberId}> proposed the workspace skill \`${name}\`: ${escapeSlack(description)}\nRead it with \`skill review ${id}\`, then use \`skill approve ${id}\` or \`skill reject ${id}\`.`,
    );
    return done(
      `Proposed the workspace skill \`${name}\`. A workspace admin has to approve it before anyone can use it. Withdraw it with \`skill reject ${id}\`.`,
    );
  }

  private async remove(actor: Actor, target: z.output<typeof savedSkill>): Promise<SkillResult> {
    const { scope, name } = target;
    if (scope === "workspace" && !(await this.services.isAdmin(actor.memberId))) {
      return refused("Only workspace admins and owners can delete a workspace skill.");
    }
    if (!this.read(actor, target)) return refused(`There is no ${scope} skill named \`${name}\`.`);
    this.services.storage.sql.exec(
      "DELETE FROM skills WHERE account = ? AND owner = ? AND name = ?",
      accountOf(actor.orgId),
      this.owner(actor, scope),
      name,
    );
    if (scope === "workspace") this.record(actor, "deleted", name);
    return done(
      scope === "personal"
        ? `Deleted your personal skill \`${name}\`.`
        : `Deleted the workspace skill \`${name}\`.`,
    );
  }

  private async decide(
    actor: Actor,
    { kind, id }: { readonly kind: "approve" | "reject"; readonly id: string },
  ): Promise<SkillResult> {
    const admin = await this.services.isAdmin(actor.memberId);
    const row = this.proposal(accountOf(actor.orgId), id);
    const own = row?.proposedBy === actor.memberId;
    if (!admin && !own) return refused(adminsOnly);
    if (!row) return refused("That proposal was already decided, or it expired.");
    const { name, description, content, proposedBy } = row;
    if (kind === "approve") {
      if (!admin) return refused("A workspace admin has to approve your proposal.");
      if (!this.write(actor, "workspace", { name, description, ...content })) {
        return refused(this.full("workspace"));
      }
    }
    this.services.storage.sql.exec("DELETE FROM skill_proposals WHERE id = ?", id);
    this.record(actor, kind === "approve" ? "approved" : "rejected", name);
    if (!own) {
      await this.tell(
        proposedBy,
        kind === "approve"
          ? `<@${actor.memberId}> approved your skill \`${name}\`. Everyone in this workspace can use it now.`
          : `<@${actor.memberId}> rejected your proposed skill \`${name}\`.`,
      );
    }
    if (kind === "approve") {
      return done(`Approved \`${name}\`. Everyone in this workspace can use it now.`);
    }
    return done(own ? `Withdrew \`${name}\`.` : `Rejected \`${name}\`.`);
  }

  private owner(actor: Actor, scope: SkillScope) {
    return scope === "personal" ? actor.memberId : "";
  }

  private full(scope: SkillScope) {
    const limit = scope === "personal" ? skillLimits.personalSkills : skillLimits.workspaceSkills;
    return `Carl keeps up to ${String(limit)} ${scope} skills. Delete one first.`;
  }

  /** False when the scope already has the most skills it can. */
  private write(actor: Actor, scope: SkillScope, skill: SkillContent) {
    const { name, description, instructions, files } = skill;
    const account = accountOf(actor.orgId);
    const owner = this.owner(actor, scope);
    const names = this.summaries(account, owner).map((row) => row.name);
    const limit = scope === "personal" ? skillLimits.personalSkills : skillLimits.workspaceSkills;
    if (!names.includes(name) && names.length >= limit) return false;
    this.services.storage.sql.exec(
      `INSERT OR REPLACE INTO skills
        (account, owner, name, description, updated_by, updated_at, content)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      account,
      owner,
      name,
      description,
      actor.memberId,
      this.now(),
      JSON.stringify({ instructions, files }),
    );
    return true;
  }

  private read(actor: Actor, { scope, name }: z.output<typeof savedSkill>) {
    return this.rows(
      fullRow,
      `SELECT name, description, updated_by AS updatedBy, updated_at AS updatedAt, content
        FROM skills WHERE account = ? AND owner = ? AND name = ?`,
      accountOf(actor.orgId),
      this.owner(actor, scope),
      name,
    )[0];
  }

  private summaries(account: string, owner: string) {
    return this.list(account, owner).map(({ name, description }) => ({ name, description }));
  }

  private list(account: string, owner: string) {
    return this.rows(
      listRow,
      `SELECT name, description, updated_by AS updatedBy, updated_at AS updatedAt
        FROM skills WHERE account = ? AND owner = ? ORDER BY name`,
      account,
      owner,
    );
  }

  private proposals(account: string) {
    return this.rows(
      proposalRow,
      `SELECT id, name, description, proposed_by AS proposedBy, outside, created_at AS createdAt
        FROM skill_proposals WHERE account = ? AND created_at > ? ORDER BY created_at`,
      account,
      this.now() - proposalMs,
    );
  }

  private proposal(account: string, id: string) {
    return this.rows(
      fullProposalRow,
      `SELECT id, name, description, proposed_by AS proposedBy, outside, created_at AS createdAt,
        content FROM skill_proposals WHERE account = ? AND id = ? AND created_at > ?`,
      account,
      id,
      this.now() - proposalMs,
    )[0];
  }

  private rows<Row>(row: z.ZodType<Row>, query: string, ...values: SqlStorageValue[]) {
    return row.array().parse(this.services.storage.sql.exec(query, ...values).toArray());
  }

  /** Workspace skills only: that a member has a personal skill is theirs to know. */
  private record(
    { orgId: org, memberId: member }: Actor,
    action: "added" | "changed" | "deleted" | "proposed" | "approved" | "rejected",
    name: string,
  ) {
    this.services.audit(org, member, { kind: "skill", action, name });
  }

  private async tellAdmins(author: MemberId, text: string) {
    try {
      const admins = (await this.services.admins()).filter((member) => member !== author);
      for (const member of admins.slice(0, 5)) await this.tell(member, text);
    } catch (error) {
      this.services.logger.warn("skills.admins.failed", { code: errorCode(error) });
    }
  }

  private async tell(member: MemberId, text: string) {
    try {
      await this.services.notify(member, text);
    } catch (error) {
      this.services.logger.warn("skills.dm.failed", { code: errorCode(error) });
    }
  }
}
