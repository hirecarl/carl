# 0013: Settings live in Slack App Home; no web dashboard

- Status: Proposed; partly superseded by [0019](0019-web-control-plane-and-auth.md) (the web pages list) and [0039](0039-web-dashboard.md) (hosted settings in the dashboard)
- Date: 2026-12-02

## Context
Mission rules: one or two clicks, and no days spent on settings pages. Slack's App Home tab renders Block Kit, with modals for forms.

## Decision
All settings live in Carl's App Home tab, using modals for input:
- model and API keys
- integrations (MCP and GitHub)
- tool policy
- caps and usage
- memory
- schedules
- who can use Carl

Admin-only sections are gated on Slack admin status, or on the user who installed Carl.

### As built (December 2026)
App Home now holds:
- **Model:** the default model, with a select for admins (stored per workspace, ADR 0008).
- **Model keys (self-host only):** per provider, "Saved in Slack", "From environment" or "Not set". Admins save or replace a key in a modal. Keys are sealed with `MCP_TOKEN_ENCRYPTION_KEY` (the MCP credential scheme, with its own purpose); without it, Home says to set it. No part of a key is ever shown or sent back to Slack. Hosted workspaces have no key section.
- **Connections:** MCP connections by name and status, read-only (manage them with the `connect` commands), and whether GitHub is configured.
- **Spend:** the member's own spend, limit and remaining amount. Admins also see the workspace total, cap or credit status, default member limit and per-member overrides, with modals to change limits (ADR 0011).
- **Memory:** the newest 20 saved channel facts. Admins can delete any fact, after a confirm dialog.

Members get the same Home without buttons or selects. Every interaction re-checks admin status on the server, and a refused action changes nothing. Interactions arrive at `/slack/interactivity` and go through a routing table keyed by `action_id` or `callback_id` prefix (`home:` for these). Tool policy, schedules and who can use Carl are not in Home yet.

The only web pages are: the OAuth landing and success pages, the GitHub App and MCP OAuth callbacks, the Stripe top-up page (v0.2), and static docs.

## Consequences
- No auth system or frontend app to build or secure.
- Block Kit limits complex views. If usage charts become important, we may add a read-only web view signed in through Slack, recorded in a new ADR.
- Teams (v0.2) needs an equivalent; Adaptive Cards in a personal tab are the likely route.

## Alternatives considered
- A Next.js dashboard with Slack sign-in: days of work, a second deployable, and more attack surface.
