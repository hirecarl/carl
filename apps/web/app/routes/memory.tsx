import { MAX_LEARNING_CHANNELS } from "@carl/slack";
import type { SlackNames } from "@carl/slack";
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
} from "../dashboard-ui.js";
import { LearnedFactsPanel } from "../learned-facts.js";
import { NamePicker, NamesUnavailable } from "../name-picker.js";
import type { Route } from "./+types/memory.js";

export { action, channelsLoader as loader } from "../settings-route.js";

const unlisted = "Private, shared or archived channel";

type Settings = NonNullable<Route.ComponentProps["loaderData"]["settings"]>;

function Facts({
  memory: { facts, total },
  names,
  admin,
  team,
}: {
  readonly names: SlackNames | undefined;
  readonly memory: Settings["memory"];
  readonly admin: boolean;
  readonly team: string | undefined;
}) {
  const channels = new Map(names?.names.map(({ id, name }) => [id, `#${name}`]));
  const missing = names && !names.partial ? unlisted : "Slack channel";
  return (
    <Panel
      id="saved-facts"
      title="Saved facts"
      help={[
        total > facts.length
          ? `Showing ${String(facts.length)} of ${String(total)}.`
          : "Carl uses a fact only in the channel it came from.",
        admin ? "" : "Only Slack workspace admins can delete these here.",
      ].join(" ")}
    >
      {facts.length ? (
        <ul className="list">
          {facts.map(({ id, channelId, text }) => (
            <li key={id} className="fact">
              <p>{text}</p>
              <span className="chip" title={channelId}>
                {channelId.startsWith("D")
                  ? "Direct message"
                  : (channels.get(channelId) ?? missing)}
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
  const { team, settings, names, notice } = loaderData;
  const search = actionData?.search;
  const learned = search?.learned ?? loaderData.learned;
  const channels = settings?.learningChannels;
  return (
    <>
      <PageTitle title="Memory">What Carl remembers from your Slack channels.</PageTitle>
      <Notice>{notice}</Notice>
      {settings && (
        <Facts
          memory={settings.memory}
          names={names}
          admin={settings.role === "admin"}
          team={team}
        />
      )}
      {channels && (
        <div className="panel">
          <Setting
            id="learning-channels"
            label="Learning channels"
            help="Carl joins the channels you tick and learns from them. He also learns from every other public channel he’s in, and unticking one doesn’t make him leave. To stop him learning from a channel, remove him from it in Slack."
          >
            {names ? (
              <SettingsForm key={channels.join()} team={team} kind="learning">
                <NamePicker
                  field="channels"
                  label="Learning channels"
                  prefix="#"
                  directory={names}
                  chosen={channels}
                  unlisted={names.partial ? "Channel not listed here" : unlisted}
                  max={MAX_LEARNING_CHANNELS}
                />
                <SaveButton />
              </SettingsForm>
            ) : (
              <NamesUnavailable />
            )}
          </Setting>
        </div>
      )}
      {learned && (
        <LearnedFactsPanel
          learned={learned}
          names={names}
          query={search?.query ?? ""}
          team={team}
        />
      )}
      <Toast result={actionData} />
    </>
  );
}
