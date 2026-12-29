import { visibleText } from "@carl/slack";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Form } from "react-router";
import { skillPage, skillsAction } from "../../src/skills.js";
import { servicesContext } from "../context.js";
import { dashboardLink } from "../dashboard-link.js";
import {
  Confirm,
  Notice,
  PageTitle,
  Panel,
  SaveButton,
  SettingsForm,
  TeamField,
  Toast,
  WorkspaceLink,
} from "../dashboard-ui.js";
import { dayAndTime } from "../dates.js";
import { SkillFields } from "../skill-fields.js";
import type { Route } from "./+types/skill.js";

export function loader({ request, context, params }: Route.LoaderArgs) {
  return skillPage(request, context.get(servicesContext)(), params);
}

export function action({ request, context }: Route.ActionArgs) {
  return skillsAction(request, context.get(servicesContext)());
}

type Page = NonNullable<Route.ComponentProps["loaderData"]["page"]>;
interface Team {
  readonly team: string | undefined;
}

/** Posts to the list, which shows what happened: the skill or proposal is gone afterwards. */
function ListForm({ team, children }: Team & { readonly children: ReactNode }) {
  return (
    <Form method="post" action={dashboardLink("/app/skills", team)} className="inline-form">
      <TeamField team={team} />
      {children}
    </Form>
  );
}

/** Text to read before trusting it, so characters a page would hide are shown. */
function Literal({ text }: { readonly text: string }) {
  return <pre className="saved-instructions">{visibleText(text.replaceAll("\t", "  "))}</pre>;
}

function SkillText({ skill: { description, instructions } }: Pick<Page, "skill">) {
  return (
    <div className="panel-body">
      <p>{visibleText(description)}</p>
      <Literal text={instructions} />
    </div>
  );
}

function Files({ files }: { readonly files: Readonly<Record<string, string>> }) {
  const entries = Object.entries(files);
  if (!entries.length) return null;
  return (
    <Panel
      id="skill-files"
      title="Extra files"
      help="Carl opens these when the instructions call for them. Upload the skill again to change them."
    >
      <div className="panel-body">
        {entries.map(([path, text]) => (
          <details key={path}>
            <summary>{path}</summary>
            <Literal text={text} />
          </details>
        ))}
      </div>
    </Panel>
  );
}

function Decision({ page, team }: Team & { readonly page: Page }) {
  const { skill, admin } = page;
  if (!("id" in skill)) return null;
  return (
    <Panel
      id="decision"
      title={admin ? "Decide" : "Waiting for an admin"}
      help={
        admin
          ? "Read the instructions and every file first. Once approved, Carl follows them for everyone in this workspace."
          : "You can withdraw it while nobody has decided."
      }
    >
      <div className="panel-body">
        <ListForm team={team}>
          <input type="hidden" name="id" value={skill.id} />
          {admin && (
            <button type="submit" className="btn accent" name="kind" value="approve">
              {skill.replaces ? "Approve and replace the current skill" : "Approve"}
            </button>
          )}
          <button type="submit" className="btn" name="kind" value="reject">
            {admin ? "Reject" : "Withdraw"}
          </button>
        </ListForm>
      </div>
    </Panel>
  );
}

function Saved({ page, team }: Team & { readonly page: Page }) {
  const { skill, admin } = page;
  if ("id" in skill) return null;
  const { scope, name, description, instructions } = skill;
  if (scope === "workspace" && !admin) {
    return (
      <Panel id="skill" title="Instructions" help="Workspace admins can change this skill.">
        <SkillText skill={skill} />
      </Panel>
    );
  }
  return (
    <Panel
      id="skill"
      title="Instructions"
      aside={
        <ListForm team={team}>
          <input type="hidden" name="kind" value="delete" />
          <input type="hidden" name="scope" value={scope} />
          <input type="hidden" name="name" value={name} />
          <Confirm label="Delete skill" message={`Delete ${name}? You can’t undo this.`} />
        </ListForm>
      }
    >
      <div className="panel-body">
        <SettingsForm team={team} kind="edit">
          <input type="hidden" name="scope" value={scope} />
          <input type="hidden" name="name" value={name} />
          <SkillFields description={description} instructions={instructions} />
          <SaveButton />
        </SettingsForm>
      </div>
    </Panel>
  );
}

function about({ skill, by }: Page) {
  if ("id" in skill) return `Proposed by ${by} on ${dayAndTime(skill.createdAt)} UTC.`;
  const who =
    skill.scope === "personal" ? "Only you can see and use this." : `Last changed by ${by}.`;
  return `${who} Saved ${dayAndTime(skill.updatedAt)} UTC.`;
}

export default function SkillPage({
  loaderData,
  actionData,
}: Pick<Route.ComponentProps, "loaderData" | "actionData">) {
  const { team, page, notice } = loaderData;
  return (
    <>
      <WorkspaceLink to="/app/skills" team={team} className="back">
        <ArrowLeft size={16} aria-hidden="true" />
        All skills
      </WorkspaceLink>
      <PageTitle title={page?.skill.name ?? "Skill"}>
        {page ? about(page) : "Instructions Carl follows for one kind of task."}
      </PageTitle>
      <Notice>{notice}</Notice>
      {page && (
        <>
          {"outside" in page.skill && page.skill.outside && (
            <Notice>
              Carl had read text from other people or services before this was written. Check that
              every instruction is one you want him to follow.
            </Notice>
          )}
          {"id" in page.skill && (
            <Panel id="skill" title="Instructions">
              <SkillText skill={page.skill} />
            </Panel>
          )}
          <Saved
            key={"updatedAt" in page.skill ? page.skill.updatedAt : page.skill.id}
            page={page}
            team={team}
          />
          <Files files={page.skill.files} />
          <Decision page={page} team={team} />
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
