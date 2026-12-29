import { mcpPreset, mcpPresets } from "@carl/core";
import { escapeSlack } from "../escape.js";
import { actions, button, context, divider, header, section } from "./blocks.js";
import { HOME_ACTIONS } from "./ids.js";
import type { McpPreset } from "@carl/core";
import type { ConnectionsHome } from "./types.js";
import type { HomeSection } from "./view.js";

const maxListed = 25;

/**
 * The words that `connect` takes for the presets not connected yet, personal ones apart, then the
 * ones this deployment can't sign in to. Keys only: Slack limits this line to 3,000 characters.
 */
function presetHint(
  connected: NonNullable<ConnectionsHome["mcp"]>,
  notSetUp: readonly McpPreset[],
) {
  // By preset, not name: a connection added by URL may be called what a preset is called.
  const open = mcpPreset.options.filter(
    (preset) => !connected.some((connection) => connection.preset === preset),
  );
  const ready = open.filter((preset) => !notSetUp.includes(preset));
  const missing = open.filter((preset) => notSetUp.includes(preset));
  const words = (presets: readonly McpPreset[]) =>
    presets.map((preset) => `\`${preset}\``).join(", ");
  // Personal presets such as Gmail: each member connects their own, so they're listed apart.
  const listed = ready.filter((preset) => !mcpPresets[preset].private);
  const personal = ready.filter((preset) => mcpPresets[preset].private);
  return (
    (listed.length ? ` Presets for \`connect\`: ${words(listed)}.` : "") +
    (personal.length ? ` Connect your own: ${words(personal)}.` : "") +
    (missing.length
      ? ` Not set up on this deployment: ${missing.map((preset) => mcpPresets[preset].name).join(", ")}.`
      : "")
  );
}

export function connectionsSection(
  { mcp, notSetUp, github, webUrl, ownApp, githubDelivery }: ConnectionsHome,
  admin: boolean,
): HomeSection {
  let mcpText = "*MCP:* not set up on this deployment.";
  if (mcp?.length === 0) mcpText = "*MCP:* no connections yet.";
  else if (mcp) {
    const listed = mcp
      .slice(0, maxListed)
      .map(({ name, status }) => `• ${escapeSlack(name)} · ${escapeSlack(status)}`);
    const more = mcp.length > maxListed ? [`and ${String(mcp.length - maxListed)} more`] : [];
    mcpText = ["*MCP connections:*", ...listed, ...more].join("\n");
  }
  return [
    divider,
    header("Connections"),
    section(mcpText),
    section(`*GitHub:* ${github ? "configured" : "not configured"}`),
    ...(githubDelivery
      ? [
          context(
            githubDelivery.lastEventAt !== null
              ? `Last event received <!date^${String(Math.floor(githubDelivery.lastEventAt / 1000))}^{date_short_pretty} at {time}|${new Date(githubDelivery.lastEventAt).toISOString()}>`
              : githubDelivery.verified
                ? "Webhook verified, no issue or pull request events yet"
                : "No events received yet",
          ),
        ]
      : []),
    ...(mcp && webUrl
      ? [actions({ ...button("Manage in browser", HOME_ACTIONS.manageConnections), url: webUrl })]
      : []),
    ...(mcp && admin && ownApp
      ? [actions(button("Use your own OAuth app", HOME_ACTIONS.openOwnOAuthApp))]
      : []),
    context(
      "Manage MCP connections with `@Carl connect` and `@Carl connections`." +
        (mcp ? presetHint(mcp, notSetUp ?? []) : ""),
    ),
  ];
}
