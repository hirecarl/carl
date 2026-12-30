import { commandUsage, parseSkillCommand, skillFile, skillLine } from "@carl/core";
import type { InboundMessage, OrgId } from "@carl/core";
import { escapeSlack, visibleText } from "@carl/slack";
import type { WorkspaceAgent } from "./workspace-agent.js";
import type { SkillActor, SkillChange } from "./workspace-skills.js";

/** The WorkspaceAgent stub's skill methods. */
export type SkillStore = Pick<
  DurableObjectStub<WorkspaceAgent>,
  "skillCatalog" | "skillsOverview" | "viewSkill" | "changeSkill"
>;

export interface SkillReply {
  /** One Slack message each. */
  readonly texts: readonly string[];
  /** For the member only: it shows a personal skill or a proposal. */
  readonly private: boolean;
}

const maxMessage = 12_000;
const help = `Ask Carl to save a skill in your own words, for example "save this as a skill called weekly-report". Use \`${commandUsage.showSkill}\` to read one, \`${commandUsage.runSkill}\` to run one, \`${commandUsage.deleteSkill}\` to delete one and \`${commandUsage.addSkill}\` to add one of Carl's starter skills.`;

/** Skill text as written: nothing in it formats as a link or mention, and hidden characters show. */
function shown(text: string) {
  return escapeSlack(visibleText(text.replaceAll("\t", "  ")));
}

/** Text split at line ends into messages Slack takes whole. */
function messages(text: string) {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxMessage) {
    const line = rest.lastIndexOf("\n", maxMessage);
    const end = line > 0 ? line : maxMessage;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^\n/, "");
  }
  return [...parts, rest];
}

type Overview = Awaited<ReturnType<SkillStore["skillsOverview"]>>;

function list(title: string, skills: readonly { name: string; description: string }[]) {
  return skills.length
    ? [`*${title}*\n${skills.map((row) => shown(skillLine(row))).join("\n")}`]
    : [];
}

function overviewText({ admin, workspace, personal, proposals, starters }: Overview) {
  const taken = new Set([...workspace, ...personal].map(({ name }) => name));
  const waiting = proposals.map(
    ({ id, name, proposedBy }) => `- ${name} from <@${proposedBy}>: \`skill review ${id}\``,
  );
  return [
    ...list("Workspace skills", workspace),
    ...list("Your personal skills", personal),
    ...(waiting.length
      ? [`*${admin ? "Waiting for an admin" : "Your proposals"}*\n${waiting.join("\n")}`]
      : []),
    ...list(
      "Starter skills to add",
      starters.filter(({ name }) => !taken.has(name)),
    ),
    help,
  ].join("\n\n");
}

/** Carl's exact skill commands. Undefined for an ordinary request, and for a skill to run. */
export async function skillCommand(
  message: InboundMessage,
  {
    store,
    orgId,
  }: { readonly store: () => Promise<SkillStore>; readonly orgId: OrgId | undefined },
): Promise<SkillReply | undefined> {
  if (message.trigger !== "mention" && message.trigger !== "direct") return;
  const command = parseSkillCommand(message.text);
  if (!command) return;
  const { workspaceId, userId: memberId } = message;
  const actor: SkillActor = { workspaceId, orgId, memberId };
  const skills = await store();

  if (command.kind === "list") {
    return { texts: messages(overviewText(await skills.skillsOverview(actor))), private: true };
  }
  if (command.kind === "approve" || command.kind === "reject") {
    const { text } = await skills.changeSkill(actor, { kind: command.kind, id: command.id });
    return { texts: [text], private: false };
  }
  if (command.kind === "review") {
    const found = await skills.viewSkill(actor, { proposal: command.id });
    if (!found || !("id" in found)) {
      return { texts: ["There is no such proposal waiting for you."], private: true };
    }
    const { id, name, description, instructions, files, proposedBy, outside, replaces } = found;
    const notes = [
      `*Proposed skill ${name}* from <@${proposedBy}>${replaces ? ". It replaces the current skill" : ""}.`,
      ...(outside
        ? [
            "Carl had read text from other people or services before it was written. Check it with care.",
          ]
        : []),
      `Use \`skill approve ${id}\` or \`skill reject ${id}\`.`,
    ];
    const parts = Object.entries({ [skillFile]: instructions, ...files }).map(
      ([path, text]) => `*${shown(path)}*\n${shown(text)}`,
    );
    return {
      texts: messages([notes.join("\n"), shown(description), ...parts].join("\n\n")),
      private: true,
    };
  }
  if (command.kind === "add") {
    const { text } = await skills.changeSkill(actor, { ...command, scope: "workspace" });
    return { texts: [text], private: false };
  }

  // A member's own skill comes first, as it does when Carl picks a skill for them.
  const { name } = command;
  const { personal, workspace } = await skills.skillCatalog(actor);
  const has = (rows: readonly { name: string }[]) => rows.some((row) => row.name === name);
  const scope = has(personal) ? "personal" : has(workspace) ? "workspace" : undefined;
  if (!scope) {
    return {
      texts: [`There is no skill named \`${name}\`. Use \`${commandUsage.skills}\` to see them.`],
      private: false,
    };
  }
  const isPrivate = scope === "personal";
  switch (command.kind) {
    case "run":
      return;
    case "delete": {
      const { text } = await skills.changeSkill(actor, { kind: "delete", scope, name });
      return { texts: [text], private: isPrivate };
    }
    case "show": {
      const found = await skills.viewSkill(actor, { scope, name });
      if (!found) return { texts: [`There is no skill named \`${name}\`.`], private: isPrivate };
      const files = Object.keys(found.files);
      const text = [
        `*${name}* (${scope} skill)\n${shown(found.description)}`,
        shown(found.instructions),
        ...(files.length ? [`Extra files: ${files.map(shown).join(", ")}`] : []),
      ].join("\n\n");
      return { texts: messages(text), private: isPrivate };
    }
  }
}

/** The approved call of the `change_skill` tool. */
export async function changeSkillText(
  store: SkillStore,
  actor: SkillActor,
  input: {
    readonly action: "save" | "delete" | "add";
    readonly scope: "workspace" | "personal";
    readonly name: string;
    readonly description?: string | undefined;
    readonly instructions?: string | undefined;
    readonly warning?: string | undefined;
  },
) {
  const { action, scope, name, description, instructions, warning } = input;
  let change: SkillChange;
  if (action !== "save") change = { kind: action, scope, name };
  else if (!description || !instructions) return "Give a description and instructions to save.";
  else {
    const skill = { name, description, instructions };
    change = { kind: "save", scope, skill, outside: warning !== undefined };
  }
  return (await store.changeSkill(actor, change)).text;
}
