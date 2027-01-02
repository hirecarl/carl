import { WORKSPACE_INSTRUCTIONS_LIMIT } from "@carl/core";
import type { SlackNames } from "@carl/slack";
import { useState } from "react";
import { z } from "zod";
import {
  Notice,
  PageTitle,
  Panel,
  SaveButton,
  SettingsForm,
  Toast,
  askAdmin,
} from "../dashboard-ui.js";
import { BrandPanel } from "../brand-panel.js";
import { NamePicker, NamesUnavailable } from "../name-picker.js";
import type { Route } from "./+types/instructions.js";

export { action, membersLoader as loader } from "../settings-route.js";

const textarea = z.object({ value: z.string() });

function Editor({
  initial,
  team,
}: {
  readonly initial: string;
  readonly team: string | undefined;
}) {
  const [count, setCount] = useState(initial.length);
  return (
    <SettingsForm team={team} kind="instructions">
      <textarea
        className="field"
        aria-label="Workspace instructions"
        name="text"
        rows={12}
        maxLength={WORKSPACE_INSTRUCTIONS_LIMIT}
        defaultValue={initial}
        onChange={(event) => {
          setCount(textarea.parse(event.currentTarget).value.length);
        }}
        aria-describedby="instructions-count"
      />
      <div className="row spread">
        <span className="fine" id="instructions-count">
          {count.toLocaleString("en-US")} of {WORKSPACE_INSTRUCTIONS_LIMIT.toLocaleString("en-US")}{" "}
          characters
        </span>
        <SaveButton />
      </div>
    </SettingsForm>
  );
}

function WhoCanUse({
  chosen,
  names,
  team,
}: {
  readonly chosen: readonly string[] | null;
  readonly names: SlackNames | undefined;
  readonly team: string | undefined;
}) {
  return (
    <Panel
      id="who-can-use"
      title="Who can use Carl"
      help="Admins can always use Carl. Guests and people from other companies can't use Carl at all."
    >
      <div className="panel-body">
        {names ? (
          <SettingsForm key={JSON.stringify(chosen)} team={team} kind="member-access">
            <label className="labelled">
              Who can use Carl
              <select
                className="field"
                name="mode"
                defaultValue={chosen === null ? "everyone" : "chosen"}
              >
                <option value="everyone">Everyone in this workspace</option>
                <option value="chosen">Only chosen members</option>
              </select>
            </label>
            <NamePicker
              field="members"
              label="Chosen members"
              directory={names}
              chosen={chosen ?? []}
              unlisted="Someone no longer listed"
              max={100}
            />
            <SaveButton />
          </SettingsForm>
        ) : (
          <NamesUnavailable />
        )}
      </div>
    </Panel>
  );
}

export default function Instructions({ loaderData, actionData }: Route.ComponentProps) {
  const { team, settings, names, notice } = loaderData;
  const initial = settings?.instructions ?? "";
  return (
    <>
      <PageTitle title="Instructions">
        Set guidance Carl follows on every task in this workspace.
      </PageTitle>
      <Notice>{notice}</Notice>
      {settings && (
        <Panel
          id="workspace-instructions"
          title="Workspace instructions"
          help="Tone, house rules, links Carl should know. Leave it blank to clear them."
        >
          <div className="panel-body">
            {settings.role === "admin" ? (
              <Editor key={initial} team={team} initial={initial} />
            ) : (
              <>
                <p className="saved-instructions">
                  {initial || "No workspace instructions saved."}
                </p>
                <p className="fine">{askAdmin}</p>
              </>
            )}
          </div>
        </Panel>
      )}
      {settings?.alwaysAllowShown !== undefined && (
        <Panel id="approval-buttons" title="Approval buttons">
          <div className="panel-body">
            <SettingsForm team={team} kind="always-allow" className="inline-form">
              <label>
                Always allow on approval cards
                <select
                  className="field"
                  name="shown"
                  defaultValue={settings.alwaysAllowShown ? "yes" : "no"}
                  key={String(settings.alwaysAllowShown)}
                >
                  <option value="yes">Show</option>
                  <option value="no">Hide</option>
                </select>
              </label>
              <SaveButton />
            </SettingsForm>
          </div>
        </Panel>
      )}
      {settings?.chosenMembers !== undefined && (
        <WhoCanUse chosen={settings.chosenMembers} names={names} team={team} />
      )}
      {settings?.brand && <BrandPanel brand={settings.brand} team={team} />}
      <Toast result={actionData} />
    </>
  );
}
