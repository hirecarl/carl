import { Hash } from "lucide-react";
import {
  Confirm,
  Empty,
  Notice,
  PageTitle,
  Panel,
  SaveButton,
  Setting,
  SettingsForm,
  Toast,
  askAdmin,
} from "../dashboard-ui.js";
import type { Route } from "./+types/memory.js";

export { action, loader } from "../settings-route.js";

type Settings = NonNullable<Route.ComponentProps["loaderData"]["settings"]>;

function Facts({
  memory: { facts, total },
  admin,
  team,
}: {
  readonly memory: Settings["memory"];
  readonly admin: boolean;
  readonly team: string | undefined;
}) {
  return (
    <Panel
      id="saved-facts"
      title="Saved facts"
      help={
        total > facts.length
          ? `Showing ${String(facts.length)} of ${String(total)}.`
          : "Carl uses a fact only in the channel it came from."
      }
    >
      {facts.length ? (
        <ul className="list">
          {facts.map(({ id, channelId, text }) => (
            <li key={id} className="fact">
              <p>{text}</p>
              <span className="chip">
                <Hash size={12} aria-hidden="true" />
                <span className="sr-only">Channel </span>
                {channelId}
              </span>
              {admin && (
                <SettingsForm team={team} kind="delete-fact">
                  <input type="hidden" name="id" value={id} />
                  <input type="hidden" name="channelId" value={channelId} />
                  <Confirm label="Delete fact" message="Remove this fact from Carl’s memory?" />
                </SettingsForm>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <Empty>Nothing saved yet. Write “@Carl remember” and a fact in a Slack channel.</Empty>
      )}
    </Panel>
  );
}

export default function Memory({ loaderData, actionData }: Route.ComponentProps) {
  const { team, settings, notice } = loaderData;
  const channels = settings?.learningChannels?.join("\n");
  return (
    <>
      <PageTitle title="Memory">What Carl remembers from your Slack channels.</PageTitle>
      <Notice>{notice}</Notice>
      {settings?.role === "member" && <p className="fine">{askAdmin}</p>}
      {settings && <Facts memory={settings.memory} admin={settings.role === "admin"} team={team} />}
      {channels !== undefined && (
        <div className="panel">
          <Setting
            id="learning-channels"
            label="Learning channels"
            help="Public channels Carl may learn from. Enter one Slack channel ID per line, or leave it blank to clear the list."
          >
            <SettingsForm key={channels} team={team} kind="learning">
              <textarea
                className="field mono"
                aria-label="Public channel IDs"
                name="channels"
                rows={4}
                placeholder="C07ABC1234"
                defaultValue={channels}
              />
              <SaveButton />
            </SettingsForm>
          </Setting>
        </div>
      )}
      <Toast result={actionData} />
    </>
  );
}
