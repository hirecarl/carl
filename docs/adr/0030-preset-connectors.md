# 0030: Preset connectors for vendors' official MCP servers

- Status: Proposed
- Date: 2026-12-08
- Deciders: Ikem
- Builds on: [0026](0026-mcp-connections.md), [0028](0028-tools-at-scale.md)

## Context

Carl ships two presets, Linear (OAuth) and Tavily (API key). ADR 0028 lists more vendors with official remote MCP servers. Carl's MCP client can sign in with OAuth when the vendor's authorization server offers dynamic client registration or client metadata documents, or send one static `Authorization: Bearer` key. It can't use an OAuth client registered with the vendor ahead of time, and it can't send other headers.

We checked each vendor's docs and its live OAuth metadata on 2026-12-08:

| Vendor | Endpoint | Sign-in Carl can use |
| --- | --- | --- |
| GitHub | `https://api.githubcopilot.com/mcp/readonly` | Personal access token. OAuth needs a GitHub App or OAuth App per host and [no dynamic registration](https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md). |
| Notion | `https://mcp.notion.com/mcp` | OAuth with dynamic registration or a client metadata document ([docs](https://developers.notion.com/guides/mcp/build-mcp-client)). |
| Stripe | `https://mcp.stripe.com` | OAuth with dynamic registration (sessions end after 14 days), or an agent API key ([docs](https://docs.stripe.com/mcp)). |
| Atlassian | `https://mcp.atlassian.com/v2/mcp` | OAuth with dynamic registration, after an org admin allows the client's domain ([docs](https://support.atlassian.com/security-and-access-policies/docs/control-atlassian-rovo-mcp-server-settings/)). Personal API tokens use Basic auth. |
| Google Drive | `https://drivemcp.googleapis.com/mcp/v1` | None. Google's MCP servers [support neither dynamic registration nor client metadata documents](https://docs.cloud.google.com/mcp/authenticate-mcp). |
| HubSpot | `https://mcp.hubspot.com` | None. A HubSpot [MCP auth app](https://developers.hubspot.com/docs/build-with-ai/remote-mcp-server) issues the client ID and secret. There's no registration endpoint or key option. |

## Decision

Add GitHub, Notion, Stripe and Atlassian presets in `packages/core/src/mcp/presets.ts`. Leave out Google Drive and HubSpot until Carl supports registered OAuth clients.

- **GitHub** takes a personal access token and uses the read-only endpoint, so the server offers no write tools whatever the token allows.
- **Stripe** takes an agent API key rather than OAuth. A shared Slack bot needs access that doesn't lapse every 14 days. A restricted key can hold read permissions only, and Stripe applies its approval rules to agent keys.
- **Notion** and **Atlassian** use OAuth. Atlassian also answers to `jira` and `confluence`, in `connect` and in requests.
- Each preset's Auto list holds only tools the vendor documents as reads, checked against its published tool list, with the source URL beside the list. Every other tool asks (ADR 0028). For Atlassian this includes `executeRead`, which runs only tools Atlassian classes as reads; `executeWrite` and `executeDestructive` ask.
- A bearer preset names its key and where to create it on the key form. The text comes from the preset, never from the server.
- App Home's Connections section lists the presets that aren't connected yet. The `connect` command, its help and the `connect` model tool list them from the same enum.

## Consequences

Admins can connect four more services without a custom URL. Tool names come from vendor docs, not from a live `tools/list`, because we hold no vendor accounts here. A renamed tool falls back to Ask until the list is updated. Atlassian needs an admin step outside Slack. A GitHub token or Stripe key that the vendor rejects marks the connection for reconnection, as Tavily's does.

## Alternatives considered

- Stripe through OAuth: re-authorizing every 14 days breaks schedules.
- GitHub on the default endpoint with a curated list: the read-only endpoint is enforced by GitHub, not by Carl.
- Registered OAuth clients for Google and HubSpot: each self-hoster would create a cloud project or app and paste secrets into Carl, which needs its own design.

## Addendum, 2026-12-09: Sentry, PostHog, Granola and Intercom

Four more vendors' servers accept dynamic registration, checked against each server's OAuth metadata:

| Vendor | Endpoint | Auto list source |
| --- | --- | --- |
| Sentry | `https://mcp.sentry.dev/mcp` | Tools annotated `readOnlyHint` in the open-source [sentry-mcp](https://github.com/getsentry/sentry-mcp) catalog, limited to issue triage. |
| PostHog | `https://mcp.posthog.com/mcp` | Tools annotated `readOnlyHint` in PostHog's [MCP schema](https://github.com/PostHog/posthog/tree/master/services/mcp/schema), limited to product analytics. The server has over 1,300 tools. |
| Granola | `https://mcp.granola.ai/mcp` | The tools Granola's [docs](https://docs.granola.ai/help-center/sharing/integrations/mcp) mark read-only. |
| Intercom | `https://mcp.intercom.com/mcp` | The read tools in Intercom's [docs](https://developers.intercom.com/docs/guides/mcp). EU workspaces connect `https://mcp.eu.intercom.com/mcp` by URL. |

All four use OAuth, and each tool outside its Auto list asks, as above.

## Addendum, 2026-12-22: Make and Framer

| Vendor | Endpoint | OAuth |
| --- | --- | --- |
| Make | `https://mcp.make.com/v2` | Dynamic registration, S256 and `client_secret_post`. Members choose an organization and scopes at sign-in. [Docs](https://developers.make.com/mcp-server/make-mcp-server) |
| Framer | `https://mcp.framer.com/mcp` | Dynamic registration, S256 and public clients with the `mcp:project` scope. [Docs](https://www.framer.com/help/articles/getting-started-with-framer-mcp/) |

Carl requests `client_secret_post` when dynamically registering with Make and Superhuman Docs.

Both connections are private to the member who signs in. Neither vendor publishes tool names, so both Auto lists are empty and every tool asks by default.
