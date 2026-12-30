import {
  parseSkillFile,
  skillFile,
  skillLimits,
  skillName,
  skillScope,
  workspaceId,
} from "@carl/core";
import type { MemberId } from "@carl/core";
import { z } from "zod";
import type {
  Caller,
  ConnectionsBinding,
  SkillChange,
  SkillTarget,
} from "./connections-binding.js";
import { plainText } from "./connections.js";
import {
  agentData,
  dashboardCaller,
  dashboardPost,
  dashboardUnavailable,
  fullMemberRequired,
} from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { loadWorkspaceData } from "./dashboard-settings.js";

/** The names of the members on a page. Only admins may list them, and the page works without. */
async function memberName(binding: ConnectionsBinding, caller: Caller, admin: boolean) {
  const directory = admin
    ? await agentData(() => binding.directory({ ...caller, kind: "members" }))
    : undefined;
  const names = new Map(directory?.names.map(({ id, name }) => [id, name]));
  return (id: MemberId) => (id === caller.memberId ? "you" : (names.get(id) ?? "a member"));
}

export async function skillsPage(request: Request, services: Services) {
  const data = await loadWorkspaceData(request, services, async (binding, caller) => {
    const found = await binding.skills(caller);
    if (found.role === "ineligible") return { role: found.role };
    const { role, workspace, personal, starters, proposals } = found;
    const name = await memberName(binding, caller, role === "admin" && proposals.length > 0);
    const taken = new Set(workspace.map((skill) => skill.name));
    return {
      role,
      skills: {
        admin: role === "admin",
        workspace,
        personal,
        starters: starters.filter((starter) => !taken.has(starter.name)),
        proposals: proposals.map((row) => ({ ...row, proposedBy: name(row.proposedBy) })),
      },
    };
  });
  if (data instanceof Response) return data;
  const { result, ...scope } = data;
  return { ...scope, skills: result?.skills };
}

const target = z.union([
  z.object({ scope: skillScope, name: skillName }),
  z
    .object({ scope: z.literal("proposal"), name: z.string().regex(/^[a-z2-7]{6}$/) })
    .transform(({ name }) => ({ proposal: name })),
]);

export async function skillPage(
  request: Request,
  services: Services,
  params: { readonly scope: string; readonly name: string },
) {
  const parsed = target.safeParse(params);
  const wanted: SkillTarget | undefined = parsed.data;
  const data = await loadWorkspaceData(request, services, async (binding, caller) => {
    if (!wanted) return { role: "member" as const };
    const found = await binding.skill({ ...caller, target: wanted });
    if (found.role === "ineligible" || !found.skill) return { role: found.role };
    const { role, skill } = found;
    const admin = role === "admin";
    const name = await memberName(binding, caller, admin);
    return {
      role,
      page:
        "id" in skill
          ? { admin, skill, by: name(skill.proposedBy) }
          : { admin, skill, by: name(skill.updatedBy) },
    };
  });
  if (data instanceof Response) return data;
  const { result, notice, team } = data;
  return {
    team,
    page: result?.page,
    notice:
      result && !result.page ? "That skill isn’t available. It may have been deleted." : notice,
  };
}

const text = z.string().max(skillLimits.fileBytes * 2);
const confirm = z.literal("yes");
const named = z.object({ scope: skillScope, name: z.string().max(200) });
const form = z.discriminatedUnion("kind", [
  named.extend({ kind: z.enum(["create", "edit"]), description: text, instructions: text }),
  z.object({ kind: z.literal("upload"), scope: skillScope, replace: z.literal("yes").optional() }),
  named.extend({ kind: z.literal("add") }),
  named.extend({ kind: z.literal("delete"), confirm }),
  z.object({ kind: z.enum(["approve", "reject"]), id: z.string().max(16) }),
]);

const wrongFiles = `Choose a ${skillFile}, alone or with the text files that belong to it.`;
const isSkillFile = (path: string) => path.split("/").at(-1)?.toLowerCase() === "skill.md";

/** The uploaded files as a skill. Paths are relative to the folder that holds SKILL.md. */
async function uploaded(entries: readonly unknown[]) {
  const files = entries.filter((entry) => entry instanceof File).filter(({ name }) => name !== "");
  const [only, ...others] = files;
  if (!only) return { error: wrongFiles };
  if (files.length > skillLimits.files + 1) {
    return { error: `Choose up to ${String(skillLimits.files)} files besides ${skillFile}.` };
  }
  const main = files.filter(({ name }) => isSkillFile(name));
  const skill = others.length ? main[0] : only;
  if (!skill || main.length > 1) return { error: wrongFiles };
  const folder = skill.name.slice(0, skill.name.lastIndexOf("/") + 1);
  const read: Record<string, string> = {};
  let instructions = "";
  for (const file of files) {
    if (file.size > skillLimits.fileBytes) {
      return { error: `Keep each file to ${String(skillLimits.fileBytes / 1024)} KB or less.` };
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        await file.arrayBuffer(),
      );
    } catch {
      return { error: "Skill files must be text." };
    }
    if (file === skill) instructions = content;
    else read[file.name.startsWith(folder) ? file.name.slice(folder.length) : file.name] = content;
  }
  return parseSkillFile(instructions, read);
}

async function requestedChange(
  fields: z.output<typeof form>,
  files: readonly unknown[],
): Promise<SkillChange | { readonly error: string }> {
  switch (fields.kind) {
    case "create":
    case "edit": {
      const { scope, name, description } = fields;
      // Browsers send a text area's line breaks as CRLF.
      const instructions = fields.instructions.replaceAll("\r\n", "\n");
      const skill = { name, description, instructions };
      return { kind: "save", scope, skill, create: fields.kind === "create" };
    }
    case "upload": {
      const parsed = await uploaded(files);
      if ("error" in parsed) return parsed;
      const { scope, replace } = fields;
      return { kind: "save", scope, skill: parsed.skill, create: replace !== "yes" };
    }
    case "add":
    case "delete":
      return { kind: fields.kind, scope: fields.scope, name: fields.name };
    case "approve":
    case "reject":
      return { kind: fields.kind, id: fields.id };
  }
}

export async function skillsAction(request: Request, services: Services) {
  if (!dashboardPost(request, services))
    return new Response("Invalid request origin", { status: 403 });
  const input = await agentData(() => request.formData());
  const team = workspaceId.safeParse(input?.get("team"));
  if (!input || !team.success) return { notice: "Choose a Slack workspace." };
  const fields = form.safeParse(Object.fromEntries(input));
  if (!fields.success) return { notice: "Check the skill and try again." };
  const scope = await dashboardCaller(request, services, team.data);
  if (scope instanceof Response) return scope;
  const { caller } = scope;
  const binding = services.connections;
  if (!binding) return { notice: dashboardUnavailable };
  if (!caller) return { notice: fullMemberRequired };
  const change = await requestedChange(fields.data, input.getAll("files"));
  if ("error" in change) return { notice: change.error };
  const result = await agentData(() => binding.changeSkill({ ...caller, change }));
  return { notice: result ? plainText(result.notice) : dashboardUnavailable };
}
