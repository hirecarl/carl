# 0039: Hosted web dashboard for workspace settings

- Status: Proposed
- Date: 2026-12-14
- Partly supersedes [0013](0013-settings-in-app-home.md) and [0019](0019-web-control-plane-and-auth.md).

## Decision

Hosted Carl exposes its existing workspace settings and scheduled tasks in the web dashboard. Slack App Home and the dashboard read and write the same data through WorkspaceAgent methods. Self-hosted workspaces continue to use Slack. The dashboard uses the selected Slack workspace in the `team` query parameter.

The web Worker signs users in and checks the origin of form submissions. It invokes the existing `ConnectionsApi` entrypoint over `CARL_AGENT`. The agent verifies the installation belongs to the caller's organization and checks the caller's Slack membership and role. Admin-only data is omitted for members. Schedule changes use the creator and admin rules from Slack. For another member's schedule, admins get the same prompt preview as the Slack list. The creator can open run threads from the dashboard.

Members can also add weekly schedules on the web, starting from a ready-made prompt in `apps/web/src/ready-made-tasks.ts` or from a blank one. The form is the preview: it shows the prompt, time zone, destination and estimated cost, so there is no draft to confirm and no automatic test run. Saving uses the same storage and private-connection rule as `confirm` in Slack, but only the connection picked in the form: the prompt never picks one. Results go to the member's direct messages or to a public channel that they and Carl are both already in. Carl never joins a channel from this form, because he learns from channels he is in and only admins choose those. One-off reminders and webhook schedules stay in Slack.

Model keys pass through the web Worker in a same-origin POST before the agent checks them with the provider and the WorkspaceAgent seals them for storage. The web and agent Workers keep keys out of logs and responses. Slack uses the same validation and save path.

When channel learning is on, full Slack members signed in to the installed organization can browse and search facts Carl learned from public channels on `/app/memory`. They can open the source message in Slack or ask Carl to forget a fact. Facts members explicitly saved appear in a separate panel.

Billing moves to `/app/billing`. Old payment return links redirect with their query parameters. Usage charts sum settled Carl charges from the D1 ledger over 30 UTC dates. Charges from a workspace's own AI provider stay on the provider's bill.

On `/app/activity`, full Slack members see their own recent tasks and can open pending approvals in Slack. The workspace stores task metadata for 30 days and clears it on uninstall. Schedule titles come from the member's saved schedules, and charges come from settled entries in the billing ledger.

## Deployment

Deploy the agent before the web Worker to expose the new RPCs on the existing binding. If the binding is missing or fails, workspace pages point users to Slack. Billing and ledger history remain available.
