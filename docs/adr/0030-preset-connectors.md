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

## Addendum, 2026-12-29: 46 more presets

A preset is added only where the vendor documents its own remote server and Carl has a way to sign in. Each endpoint passed `pnpm check:presets`. We registered no client and signed in to none of them, so a vendor that refuses Carl's redirect URL at registration or token exchange would show only on first use. The four Google servers answer `tools/list` anonymously, and every name in their Auto lists is there and marked read-only; other tool names come from the vendors’ docs.

| Preset | Endpoint | Sign-in | Visibility | Auto list | Source |
| --- | --- | --- | --- | --- | --- |
| Google Docs | `https://docsmcp.googleapis.com/mcp/v1self` | Operator’s Google client | private | 1 reads | [docs](https://developers.google.com/workspace/docs/api/guides/configure-mcp-server) |
| Google Sheets | `https://sheetsmcp.googleapis.com/mcp/v1self` | Operator’s Google client | private | 2 reads | [docs](https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server) |
| Google Slides | `https://slidesmcp.googleapis.com/mcp/v1self` | Operator’s Google client | private | 3 reads | [docs](https://developers.google.com/workspace/slides/api/guides/configure-mcp-server) |
| BigQuery | `https://bigquery.googleapis.com/mcp` | Operator’s Google client | private | 5 reads | [docs](https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp) |
| Webflow | `https://mcp.webflow.com/mcp` | DCR or client metadata document | private | empty | [docs](https://developers.webflow.com/mcp/reference/overview) |
| Wix | `https://mcp.wix.com/mcp` | DCR or client metadata document | private | empty | [docs](https://dev.wix.com/docs/api-reference/articles/ai-tools/wix-mcp/about-the-wix-mcp) |
| PayPal | `https://mcp.paypal.com/mcp` | DCR or client metadata document | private | empty | [docs](https://developer.paypal.com/ai-tools/mcp-server) |
| Typeform | `https://api.typeform.com/mcp` | DCR or client metadata document | workspace | 13 reads | [docs](https://www.typeform.com/developers/mcp/) |
| Luma | `https://mcp.luma.com` | DCR or client metadata document | private | empty | [docs](https://help.luma.com/p/mcp) |
| Mercury | `https://mcp.mercury.com/mcp` | DCR or client metadata document | private | 14 reads | [docs](https://docs.mercury.com/docs/supported-tools-on-mercury-mcp) |
| Brex | `https://api.brex.com/mcp` | DCR or client metadata document | private | 16 reads | [docs](https://developer.brex.com/docs/mcp) |
| Slite | `https://api.slite.com/mcp` | DCR or client metadata document | workspace | 15 reads | [docs](https://slite.com/help/oXj1LxWD_9C16R/Slite-MCP-Tools) |
| Customer.io | `https://mcp.customer.io/mcp` | DCR or client metadata document | workspace | 6 reads | [docs](https://docs.customer.io/ai/mcp/get-started/) |
| Zapier | `https://mcp.zapier.com/api/v1/connect` | Bearer key | private | 6 reads | [docs](https://docs.zapier.com/mcp/get-started/authentication) |
| Instantly | `https://mcp.instantly.ai/mcp` | DCR or client metadata document | workspace | empty | [docs](https://developer.instantly.ai/mcp/introduction) |
| Meta Ads | `https://mcp.facebook.com/ads` | Bearer key | workspace | 15 reads | [docs](https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-get-started) |
| Semrush | `https://mcp.semrush.com/v2/mcp` | DCR or client metadata document | workspace | empty | [docs](https://developer.semrush.com/api/v4/semrush-mcp/server-setup) |
| Ahrefs | `https://api.ahrefs.com/mcp/mcp` | DCR or client metadata document | workspace | empty | [docs](https://docs.ahrefs.com/mcp/docs/introduction) |
| Gusto | `https://mcp.api.gusto.com` | DCR or client metadata document | private | empty | [docs](https://gusto.com/product/integrations/gusto-mcp) |
| Help Scout | `https://mcp.helpscout.net/mcp` | DCR or client metadata document | private | empty | [docs](https://docs.helpscout.com/article/1779-connect-your-ai-agent-with-help-scout-to-search-conversations-and-pull-reports) |
| Clay | `https://api.clay.com/v3/mcp` | DCR or client metadata document | workspace | empty | [docs](https://university.clay.com/docs/connect-to-clay-mcp) |
| Pylon | `https://mcp.usepylon.com` | DCR or client metadata document | workspace | 15 reads | [docs](https://docs.usepylon.com/pylon-docs/integrations/pylon-mcp) |
| Jotform | `https://mcp.jotform.com` | DCR or client metadata document | private | empty | [docs](https://www.jotform.com/developers/mcp/) |
| Tally | `https://api.tally.so/mcp` | DCR or client metadata document | workspace | empty | [docs](https://developers.tally.so/api-reference/mcp) |
| beehiiv | `https://mcp.beehiiv.com/mcp` | DCR or client metadata document | workspace | empty | [docs](https://www.beehiiv.com/support/article/39255979546263-getting-started-with-the-beehiiv-mcp) |
| Basecamp | `https://mcp.basecamp.com/mcp` | DCR or client metadata document | workspace | empty | [docs](https://basecamp.com/agents) |
| Fathom | `https://api.fathom.ai/mcp` | DCR or client metadata document | private | empty | [docs](https://developers.fathom.ai/mcp-docs) |
| Lucid | `https://mcp.lucid.app/mcp` | DCR or client metadata document | private | empty | [docs](https://help.lucid.co/hc/en-us/articles/42578801807508-Integrate-Lucid-with-AI-tools-using-the-Lucid-MCP-server) |
| Contentful | `https://mcp.contentful.com/mcp` | DCR or client metadata document | workspace | empty | [docs](https://www.contentful.com/developers/docs/tools/mcp-server/) |
| Sanity | `https://mcp.sanity.io` | DCR or client metadata document | workspace | empty | [docs](https://www.sanity.io/docs/ai/mcp-server) |
| Paddle | `https://mcp.paddle.com/mcp` | DCR or client metadata document | workspace | empty | [docs](https://developer.paddle.com/sdks/ai/paddle-mcp) |
| Resend | `https://mcp.resend.com/mcp` | DCR or client metadata document | workspace | empty | [docs](https://resend.com/docs/mcp-server) |
| Brevo | `https://mcp.brevo.com/v1/brevo/mcp` | DCR or client metadata document | workspace | empty | [docs](https://developers.brevo.com/docs/mcp-protocol) |
| Datadog | `https://mcp.datadoghq.com/v1/mcp` | Bearer key | workspace | 16 reads | [docs](https://docs.datadoghq.com/mcp_server/setup/) |
| Grafana Cloud | `https://mcp.grafana.com/mcp` | DCR or client metadata document | workspace | 19 reads | [docs](https://grafana.com/docs/grafana-cloud/ai-tools/mcp-servers/cloud-mcp/) |
| Netlify | `https://mcp.netlify.com/mcp` | DCR or client metadata document | private | empty | [docs](https://docs.netlify.com/build/build-with-ai/netlify-mcp-server/) |
| Railway | `https://mcp.railway.com` | DCR or client metadata document | private | empty | [docs](https://docs.railway.com/ai/mcp-server) |
| PlanetScale | `https://mcp.pscale.dev/mcp/planetscale` | DCR or client metadata document | workspace | 15 reads | [docs](https://planetscale.com/docs/connect/mcp) |
| Prisma | `https://mcp.prisma.io/mcp` | DCR or client metadata document | private | empty | [docs](https://www.prisma.io/docs/ai/mcp-tools) |
| Buildkite | `https://mcp.buildkite.com/mcp` | DCR or client metadata document | workspace | 16 reads | [docs](https://buildkite.com/docs/apis/mcp-server/tools) |
| Honeycomb | `https://mcp.honeycomb.io/mcp` | DCR or client metadata document | workspace | 15 reads | [docs](https://docs.honeycomb.io/integrations/mcp/tools) |
| Axiom | `https://mcp.axiom.co/mcp` | DCR or client metadata document | workspace | 15 reads | [docs](https://axiom.co/docs/console/intelligence/mcp-server/tools) |
| Better Stack | `https://mcp.betterstack.com` | DCR or client metadata document | workspace | 1 reads | [docs](https://betterstack.com/docs/mcp/tools/) |
| Postman | `https://mcp.postman.com/mcp` | DCR or client metadata document | private | empty | [docs](https://learning.postman.com/docs/developer/postman-api/postman-mcp-server/overview/) |
| LaunchDarkly | `https://mcp.launchdarkly.com/mcp` | DCR or client metadata document | workspace | empty | [docs](https://launchdarkly.com/docs/home/getting-started/mcp-hosted) |
| Shortcut | `https://mcp.shortcut.com/mcp` | DCR or client metadata document | workspace | empty | [docs](https://www.shortcut.com/help/integrations/mcp-server/) |

An Auto list is empty where the vendor publishes no tool names or doesn't say which only read. Sign-ins to personal, banking, payment, payroll and site-builder accounts are private to the member who connects them. Loom's tools are part of the Atlassian server, so the Atlassian preset covers them.

Two fixes come with this. A preset whose name a connection added by URL already holds now connects as `<name> 2`, because a preset takes no `as` name. A domain alias such as `make.com` matches the domain and its subdomains, not a longer or look-alike host.

With this many presets, listing every key in the `connect` help line and the model’s `connect` tool definition would cost more than all the other tool definitions together. Both now name only examples; an unknown target is answered with the full list.

### Left out

| Apps | Why |
| --- | --- |
| Figma, Canva, Square, Ramp, Gamma, Dropbox | Accept only clients or redirect URLs the vendor has approved. |
| PagerDuty | No dynamic registration; client metadata documents only from listed clients. An admin's own OAuth app works by URL. |
| SonarQube Cloud | OAuth only for approved clients; the token setup also sends a second header, which Carl can't. |
| Salesforce, Box, Zoom, Gong, DocuSign, Xero, Wrike, Front | Need an app registered in the customer's account (and, for DocuSign production, Docusign's approval). Connect by URL with [your own OAuth app](0041-own-oauth-app-for-mcp.md). |
| Microsoft 365 (Outlook, OneDrive, SharePoint) | Needs an Entra app and tenant settings. |
| Rippling, Odoo, n8n, Snowflake, Databricks | Each customer has their own server URL. Connect by URL. |
| QuickBooks, Shopify | No public official MCP endpoint we could confirm for store or company data. |
| Zendesk, Mailchimp | The vendor's docs we read describe no account MCP server, though a host answers. |
| Google Analytics, Google Ads, Search Console | No Google-hosted MCP server. |
| Convex, Deepgram | No hosted MCP server documented. |
| Triple Whale | Its help article could not be read; its documented key goes in an `x-api-key` header. |
| Otter, Read.ai, tl;dv, SurveyMonkey, Ashby | A live host or a claim, but no vendor page we could read with an endpoint. |
