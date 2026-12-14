import { ChevronRight, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import { z } from "zod";
import { connectionsAction, connectionsPage } from "../../src/connections.js";
import { dashboardUnavailable, fullMemberRequired } from "../../src/dashboard-session.js";
import { servicesContext } from "../context.js";
import { connectionStatus, connectionTone } from "../connection-status.js";
import {
  Badge,
  Empty,
  Notice,
  PageTitle,
  Panel,
  TeamField,
  Toast,
  WorkspaceLink,
  askAdmin,
} from "../dashboard-ui.js";
import { ServiceLogo } from "../service-logo.js";
import type { Route } from "./+types/connections.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return connectionsPage(request, context.get(servicesContext)());
}

export function action({ request, context }: Route.ActionArgs) {
  return connectionsAction(request, context.get(servicesContext)());
}

/** Keep the outcome banner on screen when only its query params are cleared. */
export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  const outcome = new URLSearchParams(currentUrl.search);
  outcome.delete("connected");
  outcome.delete("failed");
  const clearedParams =
    !formMethod &&
    currentUrl.pathname === nextUrl.pathname &&
    currentUrl.search !== nextUrl.search &&
    outcome.toString() === nextUrl.searchParams.toString();
  return clearedParams ? false : defaultShouldRevalidate;
}

const textInput = z.object({ value: z.string() });

type Data = Route.ComponentProps["loaderData"];

function ConnectForm({
  team,
  target,
  name,
  personal = false,
}: {
  readonly team: string;
  readonly target: string;
  readonly name: string;
  /** Personal data such as mail: always private, so there's no choice to offer. */
  readonly personal?: boolean;
}) {
  return (
    <form method="post" className="row">
      <input type="hidden" name="team" value={team} />
      <input type="hidden" name="target" value={target} />
      <button className="btn small" type="submit" name="intent" value="connect">
        Connect<span className="sr-only"> {name}</span>
      </button>
      {personal ? (
        <span className="fine">Only you</span>
      ) : (
        <label className="check">
          <input type="checkbox" name="private" />
          Only me
        </label>
      )}
    </form>
  );
}

function Connected({
  connections,
  team,
}: {
  readonly connections: Data["connections"];
  readonly team: string;
}) {
  return (
    <Panel id="connected" title="Connected">
      <ul className="list">
        {connections.map(({ id, preset, name, status, private: personal, host }) => (
          <li key={id} className="item">
            <ServiceLogo preset={preset} name={name} />
            <div className="item-main">
              <WorkspaceLink to={`/app/connections/${id}`} team={team} className="cover">
                {name}
              </WorkspaceLink>
              <span className="fine">
                {host}
                {personal && " · Only you"}
              </span>
            </div>
            <Badge tone={connectionTone[status]}>{connectionStatus[status]}</Badge>
            <ChevronRight size={17} aria-hidden="true" />
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function CustomServer({ team }: { readonly team: string }) {
  return (
    <Panel
      id="custom"
      title="Add any MCP server"
      help="Paste a public HTTPS MCP server URL. Carl asks a member to approve each tool call until an admin allows the tool."
    >
      <form method="post" className="panel-body">
        <input type="hidden" name="team" value={team} />
        <div className="inline-form">
          <input
            aria-label="MCP server URL"
            className="field"
            name="target"
            type="url"
            required
            placeholder="https://mcp.example.com/mcp"
            maxLength={2048}
          />
          <button className="btn" type="submit" name="intent" value="connect">
            Connect
          </button>
        </div>
        <label className="check">
          <input type="checkbox" name="private" />
          Only me
        </label>
      </form>
    </Panel>
  );
}

function Catalog({ data }: { readonly data: Data }) {
  const { presets, connections, notSetUp, role, team, query } = data;
  // Narrows the list as you type. Enter puts the search in the address, where it can be shared.
  const [typed, setTyped] = useState(query);
  if (!team) return null;
  const matches = (...values: string[]) =>
    values.some((value) => value.toLowerCase().includes(typed.trim().toLowerCase()));
  const connected = connections.filter(({ name, host }) => query !== "" || matches(name, host));
  const available = presets
    .filter(
      ({ preset, name, capabilities }) =>
        !connections.some((row) => row.preset === preset) && matches(name, capabilities),
    )
    .toSorted((a, b) => Number(b.connectable) - Number(a.connectable));
  return (
    <>
      {connected.length > 0 && <Connected connections={connected} team={team} />}
      <div className="section-head">
        <h2>Add a connection</h2>
        <form method="get">
          <TeamField team={team} />
          <span className="search">
            <Search size={16} aria-hidden="true" />
            <input
              aria-label="Search connections"
              className="field"
              name="q"
              type="search"
              placeholder="Search"
              value={typed}
              onChange={(event) => {
                setTyped(textInput.parse(event.currentTarget).value);
              }}
              maxLength={100}
            />
          </span>
        </form>
      </div>
      {query && (
        <p className="fine">
          Showing matches for “{query}”.{" "}
          <WorkspaceLink to="/app/connections" team={team}>
            Show all
          </WorkspaceLink>
        </p>
      )}
      {available.length ? (
        <ul className="services" aria-label="Services">
          {available.map(({ preset, name, capabilities, auth, private: personal, connectable }) => (
            <li key={preset} className="panel service" data-off={!connectable}>
              <div className="item">
                <ServiceLogo preset={preset} name={name} />
                <div className="item-main">
                  <h3>{name}</h3>
                  <span className="fine">
                    {notSetUp.includes(preset)
                      ? "Coming soon"
                      : auth === "bearer"
                        ? "Uses an API key"
                        : "Sign in to connect"}
                  </span>
                </div>
              </div>
              <p className="fine">Carl can {capabilities}.</p>
              {connectable && (
                <ConnectForm team={team} target={preset} name={name} personal={personal} />
              )}
            </li>
          ))}
        </ul>
      ) : (
        <div className="panel">
          <Empty>No services match. Try another name.</Empty>
        </div>
      )}
      {role === "admin" && <CustomServer team={team} />}
    </>
  );
}

export default function Connections({ loaderData: data, actionData }: Route.ComponentProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  // The outcome banner shows once; a reload keeps the chosen workspace only.
  useEffect(() => {
    if (searchParams.has("connected") || searchParams.has("failed")) {
      const team = searchParams.get("team");
      setSearchParams(team ? { team } : {}, { replace: true, preventScrollReset: true });
    }
  }, [searchParams, setSearchParams]);
  return (
    <>
      <PageTitle title="Connections">
        Tools Carl can use when you ask for something in Slack.
      </PageTitle>
      {data.connected && (
        <Notice>{data.connected} is connected. Carl sent you the details in Slack.</Notice>
      )}
      {data.failed && <Notice>Couldn't connect {data.failed}. Try reconnecting it.</Notice>}
      {!data.team ? (
        <div className="panel">
          <Empty>
            Add Carl to Slack first. <WorkspaceLink to="/app">Set up Carl</WorkspaceLink>
          </Empty>
        </div>
      ) : !data.available ? (
        <Notice>{dashboardUnavailable}</Notice>
      ) : data.role === "ineligible" ? (
        <Notice>{fullMemberRequired}</Notice>
      ) : (
        <>
          {data.role === "member" && (
            <p className="fine">You can connect personal services. {askAdmin}</p>
          )}
          <Catalog key={data.query} data={data} />
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
