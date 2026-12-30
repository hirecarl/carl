import type { SkillSummary } from "@carl/core";
import { skillFile, skillLimits } from "@carl/core";
import { Form } from "react-router";
import { skillsAction, skillsPage } from "../../src/skills.js";
import { servicesContext } from "../context.js";
import {
  Badge,
  Empty,
  Notice,
  PageTitle,
  Panel,
  SettingsForm,
  TeamField,
  Toast,
  WorkspaceLink,
} from "../dashboard-ui.js";
import { SkillFields } from "../skill-fields.js";
import type { Route } from "./+types/skills.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return skillsPage(request, context.get(servicesContext)());
}

export function action({ request, context }: Route.ActionArgs) {
  return skillsAction(request, context.get(servicesContext)());
}

interface Team {
  readonly team: string | undefined;
}
type Skills = NonNullable<Route.ComponentProps["loaderData"]["skills"]>;

function SkillList({
  scope,
  skills,
  team,
}: Team & {
  readonly scope: "workspace" | "personal";
  readonly skills: readonly SkillSummary[];
}) {
  return (
    <ul className="list">
      {skills.map(({ name, description }) => (
        <li key={name} className="item">
          <div className="item-main">
            <WorkspaceLink to={`/app/skills/${scope}/${name}`} team={team} className="cover">
              {name}
            </WorkspaceLink>
            <p className="fine">{description}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Proposals({ proposals, admin, team }: Team & Pick<Skills, "proposals" | "admin">) {
  return (
    <Panel
      id="proposals"
      title={admin ? "Waiting for your review" : "Your proposals"}
      help={`Nobody can use these until an admin approves them. They expire after ${String(skillLimits.proposalDays)} days.`}
    >
      <ul className="list">
        {proposals.map(({ id, name, description, proposedBy, outside }) => (
          <li key={id} className="item">
            <div className="item-main">
              <WorkspaceLink to={`/app/skills/proposal/${id}`} team={team} className="cover">
                {name}
              </WorkspaceLink>
              <p className="fine">
                From {proposedBy}. {description}
              </p>
            </div>
            {outside && <Badge tone="warn">Check with care</Badge>}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Starters({ starters, admin, team }: Team & Pick<Skills, "starters" | "admin">) {
  return (
    <Panel
      id="starters"
      title="Starter skills"
      help={
        admin
          ? "Add one for everyone in this workspace, then change it to fit your team."
          : "Add one for yourself, then change it to fit how you work."
      }
    >
      <ul className="list">
        {starters.map(({ name, description }) => (
          <li key={name} className="item">
            <div className="item-main">
              {name}
              <p className="fine">{description}</p>
            </div>
            <SettingsForm team={team} kind="add" className="inline-form">
              <input type="hidden" name="name" value={name} />
              <input type="hidden" name="scope" value={admin ? "workspace" : "personal"} />
              <button type="submit" className="btn small">
                Add<span className="sr-only"> {name}</span>
              </button>
            </SettingsForm>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function ScopeField({ admin }: Pick<Skills, "admin">) {
  return (
    <label className="labelled">
      Who can use it
      <select className="field" name="scope" defaultValue={admin ? "workspace" : "personal"}>
        <option value="workspace">
          {admin ? "Everyone in this workspace" : "Everyone, once an admin approves it"}
        </option>
        <option value="personal">Only me</option>
      </select>
    </label>
  );
}

function NewSkill({ admin, team }: Team & Pick<Skills, "admin">) {
  return (
    <>
      <Panel
        id="write-skill"
        title="Write a skill"
        help="Don’t put passwords or keys in a skill. A skill can’t give Carl new tools or skip approvals."
      >
        <div className="panel-body">
          <SettingsForm team={team} kind="create">
            <label className="labelled">
              Name
              <input
                className="field"
                name="name"
                required
                maxLength={64}
                pattern="[a-z0-9]+(-[a-z0-9]+)*"
                title="Lowercase letters, numbers and single hyphens"
                placeholder="weekly-report"
              />
            </label>
            <ScopeField admin={admin} />
            <SkillFields />
            <button type="submit" className="btn accent">
              Create skill
            </button>
          </SettingsForm>
        </div>
      </Panel>
      <Panel
        id="upload-skill"
        title="Upload a skill"
        help={`A ${skillFile} with a name and description at the top, alone or with up to ${String(skillLimits.files)} text files. Each file can be ${String(skillLimits.fileBytes / 1024)} KB, and the whole skill ${String(skillLimits.totalBytes / 1024)} KB.`}
      >
        <div className="panel-body">
          <Form method="post" encType="multipart/form-data" preventScrollReset className="form">
            <TeamField team={team} />
            <input type="hidden" name="kind" value="upload" />
            <label className="labelled">
              Files
              <input className="field" type="file" name="files" multiple required />
            </label>
            <ScopeField admin={admin} />
            <label className="choice">
              <input type="checkbox" name="replace" value="yes" />
              Replace the skill if there is one with this name
            </label>
            <button type="submit" className="btn accent">
              Upload
            </button>
          </Form>
        </div>
      </Panel>
    </>
  );
}

export default function SkillsPage({
  loaderData,
  actionData,
}: Pick<Route.ComponentProps, "loaderData" | "actionData">) {
  const { team, skills, notice } = loaderData;
  return (
    <>
      <PageTitle title="Skills">
        Instructions Carl follows for one kind of task. He picks the right one himself, or you can
        write “@Carl skill run” and its name.
      </PageTitle>
      <Notice>{notice}</Notice>
      {skills && (
        <>
          {skills.proposals.length > 0 && (
            <Proposals proposals={skills.proposals} admin={skills.admin} team={team} />
          )}
          <Panel
            id="workspace-skills"
            title="Workspace skills"
            help={
              skills.admin
                ? "Everyone in this workspace can use these."
                : "Everyone in this workspace can use these. Admins manage them."
            }
          >
            {skills.workspace.length ? (
              <SkillList scope="workspace" skills={skills.workspace} team={team} />
            ) : (
              <Empty>No workspace skills yet. Add a starter skill or write your own.</Empty>
            )}
          </Panel>
          <Panel
            id="personal-skills"
            title="Your skills"
            help="Only you can see and use these. Admins can’t read them."
          >
            {skills.personal.length ? (
              <SkillList scope="personal" skills={skills.personal} team={team} />
            ) : (
              <Empty>You have no personal skills.</Empty>
            )}
          </Panel>
          {skills.starters.length > 0 && (
            <Starters starters={skills.starters} admin={skills.admin} team={team} />
          )}
          <NewSkill admin={skills.admin} team={team} />
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
