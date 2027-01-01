import { ArrowLeft, Power } from "lucide-react";
import { connectionPage, connectionsAction } from "../../src/connections.js";
import { connectionStatus } from "../connection-status.js";
import { servicesContext } from "../context.js";
import {
  Badge,
  Confirm,
  Empty,
  Notice,
  PageTitle,
  Panel,
  SaveButton,
  SettingsForm,
  TeamField,
  Toast,
  WorkspaceLink,
  askAdmin,
} from "../dashboard-ui.js";
import { ServiceLogo } from "../service-logo.js";
import type { Route } from "./+types/connection.js";

export function loader({ request, context, params }: Route.LoaderArgs) {
  return connectionPage(request, context.get(servicesContext)(), params.id);
}

export function action({ request, context }: Route.ActionArgs) {
  return connectionsAction(request, context.get(servicesContext)());
}

const policies = {
  off: { label: "Off", tone: "" },
  ask: { label: "Asks first", tone: "warn" },
  auto: { label: "Automatic", tone: "ok" },
} as const;

type Connection = NonNullable<Route.ComponentProps["loaderData"]["connection"]>;

function Manage({
  connection: { id, name, status, ownAppSaved },
  admin,
  team,
}: {
  readonly connection: Connection;
  readonly admin: boolean;
  readonly team: string | undefined;
}) {
  const off = status === "disabled";
  return (
    <Panel id="manage" title="Manage connection">
      <div className="panel-body">
        {admin && ownAppSaved && <p className="fine">OAuth app saved</p>}
        <form method="post" className="row">
          <TeamField team={team} />
          <input type="hidden" name="id" value={id} />
          {status !== "active" && !off && (
            <button className="btn accent" type="submit" name="intent" value="reconnect">
              Reconnect
            </button>
          )}
          {admin && (
            <button className="btn" type="submit" name="intent" value={off ? "enable" : "disable"}>
              <Power size={15} aria-hidden="true" />
              {off ? "Turn on" : "Turn off"}
            </button>
          )}
        </form>
        <SettingsForm team={team}>
          <input type="hidden" name="id" value={id} />
          <input type="hidden" name="intent" value="disconnect" />
          <Confirm label="Disconnect" message={`Disconnect ${name} from Carl?`} />
        </SettingsForm>
      </div>
    </Panel>
  );
}

function Sharing({
  connection: { id, readOnly, setsLevel },
  team,
}: {
  readonly connection: Connection;
  readonly team: string | undefined;
}) {
  return (
    <Panel
      id="sharing"
      title="What other members can do"
      help="Its owner and workspace admins can always make changes. With read only, others can use only tools Carl knows are reads."
    >
      <div className="panel-body">
        {setsLevel ? (
          <SettingsForm key={String(readOnly)} team={team} className="inline-form">
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="intent" value="members" />
            <select
              className="field"
              aria-label="What other members can do"
              name="level"
              defaultValue={readOnly ? "read" : "write"}
            >
              <option value="write">Read and write</option>
              <option value="read">Read only</option>
            </select>
            <SaveButton />
          </SettingsForm>
        ) : (
          <p>{readOnly ? "Read only" : "Read and write"}</p>
        )}
      </div>
    </Panel>
  );
}

function Tools({
  connection: { id, tools },
  admin,
  team,
}: {
  readonly connection: Connection;
  readonly admin: boolean;
  readonly team: string | undefined;
}) {
  return (
    <Panel
      id="tools"
      title="Tools"
      help="Carl runs automatic tools on its own, asks in Slack before others, and never uses one that is off."
    >
      {tools.length ? (
        <ul className="list">
          {tools.map(({ name, policy, alwaysAllowed }) => (
            <li key={name} className="item tool">
              <span className="mono item-main">{name}</span>
              <Badge tone={policies[policy].tone}>
                {alwaysAllowed && policy !== "off" ? "Always allow" : policies[policy].label}
              </Badge>
              {admin && (
                <SettingsForm team={team} className="tool-actions">
                  <input type="hidden" name="id" value={id} />
                  <input type="hidden" name="tool" value={name} />
                  {policy !== "auto" && (
                    <button className="btn small" type="submit" name="intent" value="allow">
                      Make automatic<span className="sr-only">: {name}</span>
                    </button>
                  )}
                  {(policy !== "ask" || alwaysAllowed) && (
                    <button className="btn small" type="submit" name="intent" value="ask">
                      Ask<span className="sr-only">: {name}</span>
                    </button>
                  )}
                  {policy !== "off" && (
                    <button className="btn small" type="submit" name="intent" value="deny">
                      Turn off<span className="sr-only"> {name}</span>
                    </button>
                  )}
                </SettingsForm>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <Empty>No tools listed. Finish connecting the service to load its tools.</Empty>
      )}
    </Panel>
  );
}

export default function ConnectionDetail({
  loaderData,
  actionData,
}: Pick<Route.ComponentProps, "loaderData" | "actionData">) {
  const { team, connection, role, notice } = loaderData;
  const admin = role === "admin";
  return (
    <>
      <WorkspaceLink to="/app/connections" team={team} className="back">
        <ArrowLeft size={15} aria-hidden="true" />
        Connections
      </WorkspaceLink>
      <PageTitle
        title={connection?.name ?? "Connection"}
        logo={connection && <ServiceLogo preset={loaderData.preset} name={connection.name} />}
      >
        {connection
          ? `${connectionStatus[connection.status]} · ${connection.private ? "Only you" : "Whole workspace"} · ${connection.host}`
          : "Manage a tool Carl uses in Slack."}
      </PageTitle>
      <Notice>{notice ?? (connection ? undefined : "Connection not found.")}</Notice>
      {connection && (
        <>
          {!admin && <p className="fine">{askAdmin}</p>}
          {!connection.private && <Sharing connection={connection} team={team} />}
          <Tools connection={connection} admin={admin} team={team} />
          {(admin || connection.private) && (
            <Manage connection={connection} admin={admin} team={team} />
          )}
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
