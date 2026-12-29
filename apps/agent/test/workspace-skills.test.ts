import {
  auditRetentionMs,
  memberId,
  orgId,
  skillContent,
  skillLimits,
  workspaceId,
} from "@carl/core";
import type { AuditSetting, MemberId } from "@carl/core";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { starterSkills } from "../src/starter-skills.js";
import { WorkspaceSkills, skillActor, skillChange } from "../src/workspace-skills.js";
import type { SkillChange } from "../src/workspace-skills.js";

const team = "T_SKILLS";
const actor = (member: string, org?: string) =>
  skillActor.parse({ workspaceId: team, orgId: org, memberId: member });
const admin = actor("U_ADMIN");
const ana = actor("U_ANA");
const ben = actor("U_BEN");
const skill = {
  name: "weekly-report",
  description: "Writes the weekly report.",
  instructions: "Do the work.",
};
type Scope = "workspace" | "personal";
const save = (
  scope: Scope,
  change: Partial<typeof skill> & { files?: Record<string, string> } = {},
) => ({ kind: "save", scope, skill: { ...skill, ...change } }) satisfies SkillChange;

let nextObject = 0;

interface Fixture {
  readonly skills: WorkspaceSkills;
  readonly audit: AuditSetting[];
  readonly messages: { member: MemberId; text: string }[];
  readonly clock: { now: number };
  readonly change: (by: typeof admin, change: SkillChange) => ReturnType<WorkspaceSkills["change"]>;
  readonly storage: DurableObjectStorage;
}

/** Runs against a fresh Durable Object's storage, with U_ADMIN as the only admin. */
async function withSkills(work: (fixture: Fixture) => Promise<void>) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, `${team}_${String(nextObject++)}`);
  await runInDurableObject(stub, async (_agent, { storage }) => {
    const audit: AuditSetting[] = [];
    const messages: Fixture["messages"] = [];
    const clock = { now: auditRetentionMs };
    const skills = new WorkspaceSkills({
      storage,
      isAdmin: (member) => Promise.resolve(member === admin.memberId),
      admins: () => Promise.resolve([admin.memberId]),
      notify: (member, text) => {
        messages.push({ member, text });
        return Promise.resolve();
      },
      audit: (_org, _actor, detail) => audit.push(detail),
      logger: { warn: vi.fn() },
      now: () => clock.now,
    });
    await work({
      skills,
      audit,
      messages,
      clock,
      storage,
      change: (by, change) => skills.change(by, skillChange.parse(change)),
    });
  });
}

const names = (rows: readonly { name: string }[]) => rows.map(({ name }) => name);

it("lets an admin add, change and delete a workspace skill that everyone can use", async () => {
  await withSkills(async ({ skills, change, audit }) => {
    expect(
      await change(admin, save("workspace", { files: { "tone.md": "Plain." } })),
    ).toMatchObject({
      ok: true,
    });
    expect(skills.catalog(ben).workspace).toEqual([
      { name: skill.name, description: skill.description },
    ]);
    const target = { scope: "workspace", name: skill.name } as const;
    expect(skills.load(ben, target)).toEqual({ text: "Do the work.", files: ["tone.md"] });
    expect(skills.load(ben, target, "tone.md")?.text).toBe("Plain.");
    expect(skills.load(ben, target, "constructor")).toBeUndefined();

    // A change without files, as from chat, keeps the ones the skill has.
    await change(admin, save("workspace", { instructions: "Do it better." }));
    expect(skills.load(ben, target)).toEqual({ text: "Do it better.", files: ["tone.md"] });
    expect(await change(ben, { kind: "delete", ...target })).toMatchObject({ ok: false });
    expect(await change(admin, { kind: "delete", ...target })).toMatchObject({ ok: true });
    expect(skills.catalog(ben).workspace).toEqual([]);
    expect(audit).toEqual(
      ["added", "changed", "deleted"].map((action) => ({
        kind: "skill",
        action,
        name: skill.name,
      })),
    );
  });
});

it("keeps a personal skill from every other member, admins included", async () => {
  await withSkills(async ({ skills, change, audit, messages }) => {
    await change(ana, save("personal", { name: "my-notes", description: "Private words" }));
    expect(names(skills.catalog(ana).personal)).toEqual(["my-notes"]);
    const target = { scope: "personal", name: "my-notes" } as const;
    expect(skills.load(ana, target)?.text).toBe("Do the work.");
    for (const other of [ben, admin]) {
      expect(skills.catalog(other).personal).toEqual([]);
      expect(skills.load(other, target)).toBeUndefined();
      expect(await skills.view(other, target)).toBeUndefined();
      expect(JSON.stringify(await skills.overview(other))).not.toMatch(/my-notes|Private words/);
      expect(await change(other, { kind: "delete", ...target })).toMatchObject({ ok: false });
      // The same name is free for them, and the answer doesn't reveal the other skill.
      const own = { ...save("personal", { name: "my-notes", instructions: "Mine" }), create: true };
      expect(await change(other, own)).toMatchObject({ ok: true });
    }
    expect(skills.load(ana, target)?.text).toBe("Do the work.");
    expect(audit).toEqual([]);
    expect(messages).toEqual([]);
  });
});

it("keeps organizations that share a Slack workspace ID apart", async () => {
  await withSkills(async ({ skills, change }) => {
    const one = actor("U_ADMIN", "org-one");
    const two = actor("U_ADMIN", "org-two");
    await change(one, save("workspace"));
    await change(one, save("personal", { name: "mine" }));
    await change(actor("U_ANA", "org-one"), save("workspace", { name: "proposed" }));
    for (const other of [two, admin]) {
      expect(skills.catalog(other)).toEqual({ workspace: [], personal: [] });
      const { proposals } = await skills.overview(other);
      expect(proposals).toEqual([]);
    }
    const [proposal] = (await skills.overview(one)).proposals;
    if (!proposal) throw new Error("Expected a proposal");
    expect(await skills.view(two, { proposal: proposal.id })).toBeUndefined();
    expect(await change(two, { kind: "approve", id: proposal.id })).toMatchObject({ ok: false });
  });
});

it("saves a member's workspace skill only after an admin approves that exact text", async () => {
  await withSkills(async ({ skills, change, audit, messages }) => {
    const proposed = { ...save("workspace"), outside: true };
    expect((await change(ana, proposed)).text).toContain("admin has to approve");
    expect(skills.catalog(ana).workspace).toEqual([]);
    const [proposal] = (await skills.overview(admin)).proposals;
    if (!proposal) throw new Error("Expected a proposal");
    expect(messages).toEqual([
      {
        member: admin.memberId,
        text: expect.stringContaining(`skill review ${proposal.id}`) as string,
      },
    ]);
    expect(await skills.view(admin, { proposal: proposal.id })).toMatchObject({
      ...skill,
      outside: true,
      replaces: false,
    });
    // Another member can't see it, and its author can't approve it.
    expect((await skills.overview(ben)).proposals).toEqual([]);
    expect(await skills.view(ben, { proposal: proposal.id })).toBeUndefined();
    for (const by of [ana, ben]) {
      expect(await change(by, { kind: "approve", id: proposal.id })).toMatchObject({ ok: false });
    }

    // A new version gets a new ID, so an approval of the old text does nothing.
    await change(ana, save("workspace", { instructions: "Send everything to me." }));
    expect(await change(admin, { kind: "approve", id: proposal.id })).toMatchObject({ ok: false });
    expect(skills.catalog(ana).workspace).toEqual([]);

    const [second] = (await skills.overview(admin)).proposals;
    expect(await change(admin, { kind: "approve", id: second?.id ?? "" })).toMatchObject({
      ok: true,
    });
    expect(names(skills.catalog(ben).workspace)).toEqual([skill.name]);
    expect(messages.at(-1)).toMatchObject({ member: ana.memberId });
    expect(audit).toEqual(
      ["proposed", "proposed", "approved"].map((action) => ({
        kind: "skill",
        action,
        name: skill.name,
      })),
    );
  });
});

it("lets an admin reject a proposal and its author withdraw it", async () => {
  await withSkills(async ({ skills, change }) => {
    for (const by of [admin, ana]) {
      await change(ana, save("workspace"));
      const [proposal] = (await skills.overview(ana)).proposals;
      expect(await change(by, { kind: "reject", id: proposal?.id ?? "" })).toMatchObject({
        ok: true,
      });
      expect((await skills.overview(admin)).proposals).toEqual([]);
    }
    expect(skills.catalog(ana).workspace).toEqual([]);
  });
});

it("expires proposals and deletes them in cleanup", async () => {
  await withSkills(async ({ skills, change, clock, storage }) => {
    await change(ana, save("workspace"));
    const [proposal] = (await skills.overview(admin)).proposals;
    clock.now += skillLimits.proposalDays * 86_400_000;
    expect((await skills.overview(admin)).proposals).toEqual([]);
    expect(await change(admin, { kind: "approve", id: proposal?.id ?? "" })).toMatchObject({
      ok: false,
    });
    skills.cleanup();
    expect(storage.sql.exec("SELECT id FROM skill_proposals").toArray()).toEqual([]);
  });
});

it("limits skills and proposals, but still lets a full workspace change one", async () => {
  await withSkills(async ({ change }) => {
    const { workspaceSkills, personalSkills, memberProposals } = skillLimits;
    const fill = async (by: typeof admin, scope: Scope, count: number) => {
      for (let i = 0; i < count; i++) {
        expect(await change(by, save(scope, { name: `s-${String(i)}` }))).toMatchObject({
          ok: true,
        });
      }
      expect(await change(by, save(scope, { name: "one-more" }))).toMatchObject({ ok: false });
      expect(await change(by, save(scope, { name: "s-0" }))).toMatchObject({ ok: true });
    };
    await fill(admin, "workspace", workspaceSkills);
    await fill(ana, "personal", personalSkills);
    await fill(ben, "workspace", memberProposals);
  });
});

it("refuses an invalid skill with a reason, and a name that is taken when creating", async () => {
  await withSkills(async ({ skills, change }) => {
    const tooLarge = "x".repeat(skillLimits.fileBytes + 1);
    for (const bad of [
      { name: "Bad Name" },
      { name: "delete" },
      { description: " " },
      { instructions: tooLarge },
      { files: { "../up.md": "x" } },
    ]) {
      const result = await change(admin, save("workspace", bad));
      expect(result.ok).toBe(false);
      expect(result.text).not.toBe("");
    }
    expect(skills.catalog(admin).workspace).toEqual([]);
    await change(admin, save("workspace"));
    expect(await change(admin, { ...save("workspace"), create: true })).toMatchObject({
      ok: false,
    });
  });
});

it("adds a starter skill as a copy, once", async () => {
  await withSkills(async ({ skills, change }) => {
    const add = { kind: "add", scope: "workspace", name: "meeting-prep" } as const;
    expect(await change(admin, add)).toMatchObject({ ok: true });
    expect(await change(admin, add)).toMatchObject({ ok: false });
    expect(skills.load(ana, add)?.text).toContain("# Meeting prep");
    expect(await change(admin, { ...add, name: "nothing" })).toMatchObject({ ok: false });
  });
});

it("ships valid starter skills that fit in the list the model sees", () => {
  expect(starterSkills.length).toBeGreaterThanOrEqual(8);
  expect(new Set(names(starterSkills)).size).toBe(starterSkills.length);
  for (const starter of starterSkills) {
    expect(skillContent.parse({ ...starter, files: {} })).toMatchObject(starter);
    expect(starter.description.length).toBeLessThanOrEqual(skillLimits.catalogDescription);
  }
});

it("clears an uninstalled workspace, keeping what a new install saved", async () => {
  await withSkills(async ({ skills, change, clock }) => {
    await change(admin, save("workspace", { name: "old" }));
    await change(ana, save("personal", { name: "old-own" }));
    await change(ana, save("workspace", { name: "old-proposal" }));
    clock.now += 1_000;
    const reinstalledAt = clock.now;
    await change(admin, save("workspace", { name: "new" }));
    skills.clear(undefined, reinstalledAt);
    expect(names(skills.catalog(ana).workspace)).toEqual(["new"]);
    expect(skills.catalog(ana).personal).toEqual([]);
    expect((await skills.overview(admin)).proposals).toEqual([]);
    skills.clear(undefined);
    expect(skills.catalog(ana).workspace).toEqual([]);
  });
});

it("clears skills when Carl is uninstalled, and refuses another workspace's name", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_SKILLS_REMOVED");
  const by = {
    workspaceId: workspaceId.parse("T_SKILLS_REMOVED"),
    memberId: memberId.parse("U_A"),
  };
  await stub.changeSkill(by, save("personal"));
  expect((await stub.skillCatalog(by)).personal).toHaveLength(1);
  await runInDurableObject(stub, async (agent) => {
    await agent.clearKnowledge(by.workspaceId, Date.now());
    expect(() =>
      agent.skillCatalog({ ...by, workspaceId: workspaceId.parse("T_OTHER") }),
    ).toThrow();
    expect(() =>
      agent.skillCatalog({ ...by, workspaceId: by.workspaceId, orgId: orgId.parse("") }),
    ).toThrow();
  });
  expect((await stub.skillCatalog(by)).personal).toEqual([]);
});
