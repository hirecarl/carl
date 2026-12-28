import { formatUsd, microUsd, modelOptionValue, scheduleConnectionLimit } from "@carl/core";
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { Form, useNavigation } from "react-router";
import { z } from "zod";
import { newTaskAction, newTaskPage } from "../../src/new-task.js";
import { repeats } from "../../src/ready-made-tasks.js";
import { servicesContext } from "../context.js";
import { Notice, PageTitle, Panel, TeamField, Toast, WorkspaceLink } from "../dashboard-ui.js";
import { NamePicker, NamesUnavailable } from "../name-picker.js";
import { ServiceLogo } from "../service-logo.js";
import type { Route } from "./+types/new-task.js";

export function loader({ request, context, params }: Route.LoaderArgs) {
  return newTaskPage(request, context.get(servicesContext)(), params.id);
}

export function action({ request, context }: Route.ActionArgs) {
  return newTaskAction(request, context.get(servicesContext)());
}

type Ready = Extract<Route.ComponentProps["loaderData"], { readonly task: object }>;
type Connection = Ready["connections"][number];
const selectInput = z.object({ value: z.string() });

function ConnectFirst({
  tools,
  team,
}: {
  readonly tools: Ready["tools"];
  readonly team: Ready["team"];
}) {
  return (
    <Panel
      id="connect-first"
      title={tools.length > 1 ? "Connect one of these first" : "Connect this first"}
      help="Carl needs it to do this task. Some services can only be connected by a Slack workspace admin."
    >
      <ul className="list">
        {tools.map(({ preset, name }) => (
          <li key={preset} className="item">
            <ServiceLogo preset={preset} name={name} />
            <span className="item-main">{name}</span>
            <WorkspaceLink
              to={`/app/connections?q=${encodeURIComponent(name)}`}
              team={team}
              className="btn small"
            >
              Connect<span className="sr-only"> {name}</span>
            </WorkspaceLink>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function ToolChoice({
  connections,
  chosen,
  onChoose,
}: {
  readonly connections: readonly Connection[];
  readonly chosen: readonly string[];
  readonly onChoose: (id: string) => void;
}) {
  return (
    <fieldset className="names">
      <legend>Connections to use</legend>
      {connections.length > scheduleConnectionLimit && (
        <p className="fine">Choose up to {scheduleConnectionLimit} connections.</p>
      )}
      <div className="choices">
        {connections.map(({ id, name, personal }) => (
          <label key={id} className="choice">
            <input
              type="checkbox"
              name="connection"
              value={id}
              checked={chosen.includes(id)}
              disabled={!chosen.includes(id) && chosen.length >= scheduleConnectionLimit}
              onChange={() => {
                onChoose(id);
              }}
            />
            {name}
            {personal && <span className="fine">Only you</span>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Destination({
  channels,
  personal,
  team,
}: {
  /** Whether the task is for a channel to begin with. */
  readonly team: boolean;
  readonly channels: Ready["channels"];
  readonly personal: Connection | undefined;
}) {
  const [inChannel, setInChannel] = useState(team);
  const toChannel = inChannel && !personal;
  return (
    <fieldset className="names">
      <legend>Where Carl posts it</legend>
      <div className="choices">
        <label className="choice">
          <input
            type="radio"
            name="to"
            value="me"
            checked={!toChannel}
            onChange={() => {
              setInChannel(false);
            }}
          />
          Message me directly
          <span className="fine">Only you see the results.</span>
        </label>
        <label className="choice">
          <input
            type="radio"
            name="to"
            value="channel"
            checked={toChannel}
            disabled={Boolean(personal)}
            onChange={() => {
              setInChannel(true);
            }}
          />
          Post in a channel
          <span className="fine">
            {personal ? `${personal.name} is connected only for you.` : "Everyone there sees it."}
          </span>
        </label>
      </div>
      {toChannel &&
        (channels ? (
          <>
            <NamePicker field="channel" label="Choose a channel" prefix="#" directory={channels} />
            <p className="fine">
              Only public channels that you and Carl are both in are listed. To add one, type
              “/invite @Carl” in that channel, then reload this page in a minute.
            </p>
          </>
        ) : (
          <NamesUnavailable />
        ))}
      <p className="fine">
        {toChannel ? "People in that channel, workspace admins" : "Workspace admins"} and owners can
        see part of this task’s text in Carl’s list of schedules.
      </p>
    </fieldset>
  );
}

function Setup({ data }: { readonly data: Ready }) {
  const { task, team, tools, connections, channels, tz, models } = data;
  const first = tools.length ? connections[0]?.id : undefined;
  const [chosen, setChosen] = useState(first ? [first] : []);
  const [model, setModel] = useState("");
  const cost = model
    ? models.find(({ spec }) => modelOptionValue(spec) === model)?.cost
    : data.cost;
  const sending = useNavigation().state !== "idle";
  const personal = connections.find(({ id, personal }) => personal && chosen.includes(id));
  return (
    <Form method="post" className="panel">
      <div className="panel-body form task-form">
        <TeamField team={team} />
        <label className="labelled">
          What Carl should do
          <textarea
            className="field"
            name="prompt"
            rows={task.prompt ? 6 : 4}
            maxLength={2000}
            required
            defaultValue={task.prompt}
            placeholder="For example: list our newest customers and what each one signed up for."
          />
        </label>
        {models.length > 0 && (
          <label className="labelled">
            Model
            <select
              className="field"
              name="model"
              value={model}
              onChange={(event) => {
                setModel(selectInput.parse(event.currentTarget).value);
              }}
            >
              <option value="">Workspace default</option>
              {models.map(({ spec }) => {
                const id = modelOptionValue(spec);
                return (
                  <option key={id} value={id}>
                    {id}
                  </option>
                );
              })}
            </select>
          </label>
        )}
        {connections.length > 0 && (
          <ToolChoice
            connections={connections}
            chosen={chosen}
            onChoose={(id) => {
              setChosen((current) =>
                current.includes(id) ? current.filter((picked) => picked !== id) : [...current, id],
              );
            }}
          />
        )}
        <div className="task-when">
          <label className="labelled">
            How often
            <select className="field" name="repeat" defaultValue={task.repeat}>
              {repeats.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="labelled">
            Time
            <input className="field" type="time" name="time" required defaultValue={task.time} />
          </label>
        </div>
        <p className="fine">
          Uses the time zone from your Slack profile: {tz.replaceAll("_", " ")}.
        </p>
        <Destination channels={channels} personal={personal} team={task.team ?? false} />
        <div className="task-submit">
          <button
            type="submit"
            className="btn accent"
            disabled={sending || (tools.length > 0 && chosen.length === 0)}
          >
            {sending ? "Turning on…" : "Turn on"}
          </button>
          <p className="fine">
            {cost !== undefined &&
              `Estimated cost up to ${formatUsd(microUsd(Math.ceil(cost / 10_000) * 10_000))} each time it runs. `}
            You can pause or delete it whenever you like.
          </p>
        </div>
      </div>
    </Form>
  );
}

export default function NewTask({ loaderData: data, actionData }: Route.ComponentProps) {
  const task = "task" in data ? data.task : undefined;
  return (
    <>
      <WorkspaceLink to="/app/schedules/new" team={data.team} className="back">
        <ArrowLeft size={16} aria-hidden="true" />
        All tasks
      </WorkspaceLink>
      <PageTitle title={task?.title ?? "Add a task"}>
        {task?.about ?? "Pick something for Carl to do on repeat."}
      </PageTitle>
      {"notice" in data && <Notice>{data.notice}</Notice>}
      {"task" in data &&
        (data.tools.length > 0 && !data.connections.length ? (
          <ConnectFirst tools={data.tools} team={data.team} />
        ) : (
          <Setup key={`${data.team ?? ""}:${data.task.id}`} data={data} />
        ))}
      <Toast result={actionData} />
    </>
  );
}
