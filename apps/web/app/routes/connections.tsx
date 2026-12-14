import type { McpPreset } from "@carl/core";
import { useEffect, useRef } from "react";
import { useSearchParams, useSubmit } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import { connectionsAction, connectionsPage } from "../../src/connections.js";
import { servicesContext } from "../context.js";
import type { Route } from "./+types/connections.js";

/** Each service's logo. Every preset has one; a custom server gets a lettered tile. */
const logos: Readonly<Record<McpPreset, string>> = {
  linear: "/assets/logos/linear.svg",
  tavily: "/assets/logos/tavily.svg",
  github: "/assets/logos/github.svg",
  notion: "/assets/logos/notion.svg",
  stripe: "/assets/logos/stripe.svg",
  atlassian: "/assets/logos/atlassian.svg",
  sentry: "/assets/logos/sentry.svg",
  posthog: "/assets/logos/posthog.svg",
  granola: "/assets/logos/granola.png",
  intercom: "/assets/logos/intercom.svg",
  hubspot: "/assets/logos/hubspot.svg",
  asana: "/assets/logos/asana.svg",
  gmail: "/assets/logos/gmail.svg",
  "google-calendar": "/assets/logos/google-calendar.svg",
  "google-drive": "/assets/logos/google-drive.svg",
  clickup: "/assets/logos/clickup.svg",
  airtable: "/assets/logos/airtable.svg",
  vercel: "/assets/logos/vercel.svg",
  mixpanel: "/assets/logos/mixpanel.svg",
  supabase: "/assets/logos/supabase.svg",
  neon: "/assets/logos/neon.svg",
  miro: "/assets/logos/miro.svg",
  todoist: "/assets/logos/todoist.svg",
  calendly: "/assets/logos/calendly.svg",
  "monday-com": "/assets/logos/monday-com.png",
  attio: "/assets/logos/attio.png",
  amplitude: "/assets/logos/amplitude.png",
  "close-crm": "/assets/logos/close-crm.png",
  pipedrive: "/assets/logos/pipedrive.png",
  fireflies: "/assets/logos/fireflies.png",
};

const statusText = {
  pending: "Waiting for sign-in",
  active: "Connected",
  needs_auth: "Needs reconnecting",
  disabled: "Turned off",
  failed: "Connection failed",
};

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

type Data = Route.ComponentProps["loaderData"];
type Connection = Data["connections"][number];

function Logo({ preset, name }: { readonly preset: McpPreset | null; readonly name: string }) {
  const src = preset ? logos[preset] : undefined;
  return src ? (
    <img className="service-logo" src={src} width="36" height="36" alt="" />
  ) : (
    <span className="service-logo lettered" aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

function ConnectionButtons({
  team,
  connection,
  admin,
}: {
  readonly team: string;
  readonly connection: Connection;
  readonly admin: boolean;
}) {
  const allowed = admin || connection.private;
  const reconnect = allowed && connection.status !== "active" && connection.status !== "disabled";
  return (
    <div className="row">
      {reconnect && (
        <form method="post">
          <input type="hidden" name="team" value={team} />
          <input type="hidden" name="id" value={connection.id} />
          <button className="btn ghost" type="submit" name="intent" value="reconnect">
            Reconnect
          </button>
        </form>
      )}
      {allowed && (
        <form method="post">
          <input type="hidden" name="team" value={team} />
          <input type="hidden" name="id" value={connection.id} />
          <button className="linkbtn" type="submit" name="intent" value="disconnect">
            Disconnect
          </button>
        </form>
      )}
    </div>
  );
}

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
    <form method="post" className="connect-form">
      <input type="hidden" name="team" value={team} />
      <input type="hidden" name="target" value={target} />
      <button className="btn accent" type="submit" name="intent" value="connect">
        Connect<span className="sr-only"> {name}</span>
      </button>
      {personal ? (
        <span className="fine">Only you</span>
      ) : (
        <label className="fine private-toggle">
          <input type="checkbox" name="private" />
          Only me
        </label>
      )}
    </form>
  );
}

function Catalog({ data }: { readonly data: Data }) {
  const { presets, connections, notSetUp, role, team } = data;
  if (!team) return null;
  const admin = role === "admin";
  const custom = connections.filter((row) => row.preset === null);
  return (
    <>
      <ul className="services" aria-label="Services">
        {presets.map(({ preset, name, capabilities, auth, private: personal, connectable }) => {
          const connection = connections.find((row) => row.preset === preset);
          const unavailable = !connection && notSetUp.includes(preset);
          return (
            <li key={preset} className="service">
              <div className="service-head">
                <Logo preset={preset} name={name} />
                <div>
                  <h3>{name}</h3>
                  <p className="fine">
                    {connection
                      ? `${statusText[connection.status]}${connection.private ? " · only you" : ""}`
                      : unavailable
                        ? "Coming soon"
                        : auth === "bearer"
                          ? "API key"
                          : "Sign in"}
                  </p>
                </div>
              </div>
              <p className="service-about">Carl can {capabilities}.</p>
              {connection ? (
                <ConnectionButtons team={team} connection={connection} admin={admin} />
              ) : (
                connectable && (
                  <ConnectForm team={team} target={preset} name={name} personal={personal} />
                )
              )}
            </li>
          );
        })}
        {custom.map((connection) => (
          <li key={connection.id} className="service">
            <div className="service-head">
              <Logo preset={null} name={connection.name} />
              <div>
                <h3>{connection.name}</h3>
                <p className="fine">
                  {statusText[connection.status]} · <span className="mono">{connection.host}</span>
                </p>
              </div>
            </div>
            <ConnectionButtons team={team} connection={connection} admin={admin} />
          </li>
        ))}
      </ul>
      {admin && (
        <section className="card" aria-labelledby="custom-title">
          <h2 id="custom-title">Add any MCP server</h2>
          <p className="fine">
            Paste a public HTTPS MCP server URL. Carl asks a member to approve each tool call until
            an admin allows the tool.
          </p>
          <form method="post" className="connect-form">
            <input type="hidden" name="team" value={team} />
            <label className="sr-only" htmlFor="custom-url">
              MCP server URL
            </label>
            <input
              id="custom-url"
              className="field"
              name="target"
              type="url"
              required
              placeholder="https://mcp.example.com/mcp"
              maxLength={2048}
            />
            <label className="fine private-toggle">
              <input type="checkbox" name="private" />
              Only me
            </label>
            <button className="btn ghost" type="submit" name="intent" value="connect">
              Connect
            </button>
          </form>
        </section>
      )}
    </>
  );
}

export default function Connections({ loaderData, actionData }: Route.ComponentProps) {
  const data = loaderData;
  const [searchParams, setSearchParams] = useSearchParams();
  const submit = useSubmit();
  const picker = useRef<HTMLFormElement>(null);
  // The outcome banner shows once; a reload keeps the chosen workspace only.
  useEffect(() => {
    if (searchParams.has("connected") || searchParams.has("failed")) {
      const team = searchParams.get("team");
      setSearchParams(team ? { team } : {}, { replace: true, preventScrollReset: true });
    }
  }, [searchParams, setSearchParams]);
  const notice = actionData && "notice" in actionData ? actionData.notice : undefined;
  const personal = data.presets.filter((preset) => preset.connectable).map(({ name }) => name);
  return (
    <>
      <title>Connections | Carl</title>
      <div className="card-head">
        <h1>Connections</h1>
        <a className="linkbtn" href="/app">
          Back to Carl
        </a>
      </div>
      <p className="sub">
        Connect the tools your team uses. Carl reads from them when someone asks in Slack, and asks
        before changing anything. You can also connect from Slack with{" "}
        <span className="mono">@Carl connect</span>.
      </p>
      {data.connected && (
        <p className="alert ok" role="status">
          {data.connected} is connected. Carl sent you the details in Slack.
        </p>
      )}
      {data.failed && (
        <p className="alert danger" role="alert">
          Couldn't connect {data.failed}. Try again, or reconnect it later.
        </p>
      )}
      {notice && (
        <p className="alert" role="status">
          {notice}
        </p>
      )}
      {data.workspaces.length > 1 && (
        <form method="get" className="row workspace-picker" ref={picker}>
          <label htmlFor="team">Slack workspace</label>
          <select
            id="team"
            name="team"
            className="field"
            defaultValue={data.team}
            // Choosing a workspace shows its connections right away.
            onChange={() => {
              if (picker.current) void submit(picker.current, { preventScrollReset: true });
            }}
          >
            {data.workspaces.map(({ teamId, teamName }) => (
              <option key={teamId} value={teamId}>
                {teamName}
              </option>
            ))}
          </select>
          <noscript>
            <button className="btn ghost" type="submit">
              Show
            </button>
          </noscript>
        </form>
      )}
      {!data.workspaces.length ? (
        <p className="empty">
          Add Carl to Slack first. <a href="/app">Set up Carl</a>
        </p>
      ) : !data.available ? (
        <p className="empty">
          Connecting from the web isn't available right now. Use Slack instead.
        </p>
      ) : data.role === "ineligible" ? (
        <p className="empty">
          Sign in with the Slack account you use in this workspace. Guests can't manage connections.
        </p>
      ) : (
        <>
          {data.role !== "admin" && (
            <p className="alert" role="status">
              Only Slack workspace admins and owners can add connections for the whole workspace.
              Ask one to connect a service.
              {personal.length > 0 && ` You can connect your own ${personal.join(", ")}.`}
            </p>
          )}
          <Catalog data={data} />
        </>
      )}
    </>
  );
}
