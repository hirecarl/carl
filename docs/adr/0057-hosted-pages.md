# 0057: Pages at a stable link

- Status: Proposed
- Date: 2027-01-01
- Deciders: Maintainers
- Builds on: [0012](0012-approvals-and-security.md), [0031](0031-analysis-sandbox.md), [0039](0039-web-dashboard.md), [0058](0058-access-levels-and-who-may-use-carl.md), [0060](0060-delete-workspace-data.md)

## Context

Members want Carl to publish a report as a web page and update it at the same link. A model writes the page, perhaps from outside content, so the page must be treated as hostile.

## Decision

- **Own address.** Pages are served only on the host in `CARL_PAGES_URL`, which serves nothing else. Without it, Carl has no page tools. Carl refuses a host equal to, above or below the agent's or dashboard's host. A separate registrable domain is recommended.
- **No scripts and no network.** The response headers sandbox the page into an origin of its own, without scripts, forms or outside requests. Scripts are left out because a policy can't stop one from sending data away by navigating its own page. Charts are images or inline SVG.
- **Who can open it.** Workspace members, unless the page came from a private conversation or connection: then only its owner, until they approve sharing it. Anyone with the link only if an admin has turned public links on, and the requester approves that exact version in Slack. Later versions need a new approval. Turning public links off closes every public page, and can remove any page.
- **Opening a page.** On hosted Carl, the dashboard checks the Slack sign-in and its workspace, then sends the member back with a link that works for 60 seconds. Self-hosted Carl has no dashboard, so `page open <id>` sends a link that works for 15 minutes.
- **Limits.** 256 KiB of HTML, 1.5 MiB with images, 20 pages per member, 100 per workspace, 5 versions. A page is deleted 90 days after its last update.
- **Storage.** The workspace's own SQLite database, so the wipe and an uninstall delete pages. Links hold 160 random bits. Publishing, sharing and deleting are in the audit log, without titles or links.

## Consequences

- A page can still mislead its reader or link to a harmful site, and its CSS can hide the footer that says Carl made it.
- Anyone with a public link can pass it on. A member's short-lived link works for whoever holds it until it ends.
- The operator sees the paths of opened pages in request logs, and a public page's path is its whole link.
- Public visits are served by the workspace's Durable Object. An operator can add a Cloudflare rate limit on the pages host.
- Only the member who installed hosted Carl sees the dashboard's Pages list. Others use `pages` in Slack.

## Open product questions

The choices above hold until the owner decides:

- Public links are off until an admin turns them on. Each then still needs an approval.
- Admins see that a private page exists, not its title.
- Only the member who installed hosted Carl has the dashboard list.
- The size and count limits, and the 90 days.
- Pages have no scripts, so no interactive charts.

## Spaces later

Small web apps would need scripts, so each app needs its own origin (a wildcard subdomain), plus a data store, sign-in and quotas. The main risks are data sent out by scripts, abuse and cost. That needs its own decision.

## Alternatives considered

- The dashboard's or agent's own host: one mistake in a header would expose cookies or Slack endpoints.
- Sandboxed scripts: more interactive, but data could leave through navigation.
