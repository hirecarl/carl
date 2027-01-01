import { apiAction, apiPage } from "../../src/api-tokens.js";
import { servicesContext } from "../context.js";
import {
  Badge,
  Confirm,
  Empty,
  Notice,
  PageTitle,
  Panel,
  SettingsForm,
  Toast,
} from "../dashboard-ui.js";
import { fullDay as day } from "../dates.js";
import { SITE_URL } from "../site.js";
import type { Route } from "./+types/api.js";

export function loader({ request, context }: Route.LoaderArgs) {
  return apiPage(request, context.get(servicesContext)());
}

export function action({ request, context }: Route.ActionArgs) {
  return apiAction(request, context.get(servicesContext)());
}

interface Team {
  readonly team: string | undefined;
}
type Api = NonNullable<Route.ComponentProps["loaderData"]["api"]>;

function Tokens({ tokens, team, owners }: Team & { tokens: Api["own"]; owners?: boolean }) {
  return (
    <ul className="list">
      {tokens.map(({ id, name, owner, createdAt, expiresAt, lastUsedAt, expired }) => (
        <li key={id} className="item">
          <div className="item-main">
            {name}
            <p className="fine">
              {owners && `Belongs to ${owner}. `}
              {`ID ${id}. Created ${day(createdAt)}. `}
              {lastUsedAt === null ? "Never used. " : `Last used ${day(lastUsedAt)}. `}
              {expiresAt === null
                ? "Doesn’t expire."
                : `${expired ? "Expired" : "Expires"} ${day(expiresAt)}.`}
            </p>
          </div>
          {expired && <Badge tone="warn">Expired</Badge>}
          <SettingsForm team={team} kind="revoke" className="inline-form">
            <input type="hidden" name="id" value={id} />
            <Confirm
              label="Revoke"
              message={`Apps that use “${name}” stop working at once. You can’t undo this.`}
            />
          </SettingsForm>
        </li>
      ))}
    </ul>
  );
}

function NewToken({ team }: Team) {
  return (
    <Panel
      id="new-token"
      title="Create a token"
      help="Anyone with the token can ask Carl things as you and spend your limit. Keep it secret."
    >
      <div className="panel-body">
        <SettingsForm team={team} kind="create" once>
          <label className="labelled">
            Name
            <input
              className="field"
              name="name"
              required
              maxLength={60}
              autoComplete="off"
              placeholder="Deploy script"
            />
          </label>
          <label className="labelled">
            Expires
            <select className="field" name="expires" defaultValue="90">
              <option value="30">In 30 days</option>
              <option value="90">In 90 days</option>
              <option value="365">In a year</option>
              <option value="never">Never</option>
            </select>
          </label>
          <button type="submit" className="btn accent">
            Create token
          </button>
        </SettingsForm>
      </div>
    </Panel>
  );
}

const addresses = [
  ["REST API", "/v1/tasks"],
  ["MCP server", "/v1/mcp"],
  ["OpenAI-compatible base URL", "/v1"],
] as const;

export default function ApiPage({
  loaderData,
  actionData,
}: Pick<Route.ComponentProps, "loaderData" | "actionData">) {
  const { team, api, notice } = loaderData;
  const token = actionData && "token" in actionData ? actionData.token : undefined;
  return (
    <>
      <PageTitle title="API">
        Use Carl from scripts and other AI apps. Requests run as you, appear in your direct messages
        with Carl, and wait there when they need approval.
      </PageTitle>
      <Notice>{notice}</Notice>
      {api && (
        <>
          {!api.enabled && (
            <Notice>
              {api.admin
                ? "API access is off for this workspace. Turn it on at the bottom of this page."
                : "API access is off for this workspace. An admin can turn it on."}
            </Notice>
          )}
          {token && (
            <Panel
              id="created-token"
              title="Your new token"
              help="Copy it now. Carl stores only a fingerprint of it and can’t show it again."
            >
              <div className="panel-body">
                <input className="field" readOnly value={token} aria-label="New API token" />
              </div>
            </Panel>
          )}
          <Panel id="tokens" title="Your tokens">
            {api.own.length ? (
              <Tokens tokens={api.own} team={team} />
            ) : (
              <Empty>You have no API tokens.</Empty>
            )}
          </Panel>
          {api.enabled && <NewToken team={team} />}
          <Panel
            id="addresses"
            title="Addresses"
            help="Send the token in the header “Authorization: Bearer”."
          >
            <ul className="list">
              {addresses.map(([label, path]) => (
                <li key={path} className="item">
                  <div className="item-main hint">
                    {label} <code>{`${SITE_URL}${path}`}</code>
                  </div>
                </li>
              ))}
            </ul>
          </Panel>
          {api.admin && (
            <>
              <Panel
                id="workspace-tokens"
                title="Other members’ tokens"
                help="Admins can revoke any token, but never see its text."
              >
                {api.others.length ? (
                  <Tokens tokens={api.others} team={team} owners />
                ) : (
                  <Empty>Nobody else has an API token.</Empty>
                )}
              </Panel>
              <Panel
                id="access"
                title="API access"
                help="Turning it off stops every token in this workspace. Turning it on again makes them work."
              >
                <div className="panel-body">
                  <SettingsForm team={team} kind="access">
                    <input type="hidden" name="enabled" value={api.enabled ? "off" : "on"} />
                    <button type="submit" className="btn">
                      {api.enabled ? "Turn off API access" : "Turn on API access"}
                    </button>
                  </SettingsForm>
                </div>
              </Panel>
            </>
          )}
        </>
      )}
      <Toast result={actionData} />
    </>
  );
}
