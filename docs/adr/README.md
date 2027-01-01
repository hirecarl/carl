# Architecture decision records

We record every decision that is expensive to reverse, using the short format in [0000-template.md](0000-template.md). A decision starts as **Proposed**, becomes **Accepted** after review, and is never edited after that: a later ADR supersedes it instead.

Facts quoted in these ADRs were verified against official docs on 2026-12-02.

| # | Decision | Status |
|---|---|---|
| [0001](0001-license.md) | FSL-1.1-ALv2 license | Accepted |
| [0002](0002-runtime-cloudflare.md) | Run everything on Cloudflare Workers | Proposed |
| [0003](0003-repo-layout-and-tooling.md) | One TypeScript Worker package, pnpm, Biome, Vitest | Superseded by 0015, 0021 |
| [0004](0004-agent-architecture.md) | Agents SDK with a Durable Object per workspace and per thread | Proposed |
| [0005](0005-chat-platform-adapters.md) | Platform-agnostic core with a thin Slack adapter; Teams in v0.2 | Amended by 0020 |
| [0006](0006-code-sandbox.md) | Cloudflare Sandbox per thread, optional for self-hosters | Proposed |
| [0007](0007-integrations-mcp-and-github.md) | Remote MCP for integrations, a native GitHub App for code | Amended by 0020 |
| [0008](0008-models-and-metering.md) | Vercel AI SDK, BYOK and hosted keys, metering per call | Amended by 0018, 0020 |
| [0009](0009-data-storage-and-privacy.md) | Tenant data in the workspace Durable Object; no stored Slack messages | Partly superseded by 0029 |
| [0010](0010-memory.md) | Explicit memory facts, no conversation logs | Partly superseded by 0029 |
| [0011](0011-cost-visibility.md) | Cost control through spend limits per member and usage reports, never on messages | Accepted |
| [0012](0012-approvals-and-security.md) | Tool policy (Off, Ask, Auto) and prompt-injection posture | Amended by 0023 |
| [0013](0013-settings-in-app-home.md) | Settings live in Slack App Home; no web dashboard | Partly superseded by 0019 and 0039 |
| [0014](0014-hosted-and-self-host.md) | One codebase for hosted and self-hosted | Superseded by 0016 |
| [0015](0015-monorepo-shared-packages.md) | Monorepo with shared packages (pnpm + Turborepo) | Proposed |
| [0016](0016-carl-mode-composition-roots.md) | `CARL_MODE` picks implementations at composition roots; bundled Deploy template | Proposed |
| [0017](0017-hosted-shared-multi-tenant.md) | Hosted runs as one shared multi-tenant deployment | Proposed |
| [0018](0018-paid-before-use.md) | Paid before use: prepaid balance, reservations, integer ledger | Proposed |
| [0019](0019-web-control-plane-and-auth.md) | Hosted-only web control plane with Better Auth and React Router | Partly superseded by 0039 |
| [0020](0020-proven-libraries.md) | Use proven libraries instead of writing our own | Proposed |
| [0021](0021-engineering-rules-and-quality-gates.md) | Engineering rules, enforced by tooling | Proposed |
| [0022](0022-hosted-slack-installs-and-tenancy.md) | Hosted Slack installs, encrypted bot tokens, tenant resolution and platform keys | Proposed |
| [0023](0023-coding-pilot-tool-loop-and-github.md) | Coding pilot: bounded tool loop, GitHub installation tenancy and automatic PRs | Proposed |
| [0024](0024-one-click-self-host.md) | Deploy self-hosted Carl from the repo root, with coding as an add-on | Proposed |
| [0025](0025-scheduled-tasks.md) | Scheduled tasks from Slack | Proposed |
| [0026](0026-mcp-connections.md) | Connect remote MCP servers from Slack | Proposed |
| [0027](0027-slack-agent-surfaces.md) | Slack agent surfaces: viewed channel, suggested prompts and Stop | Accepted |
| [0028](0028-tools-at-scale.md) | Tools at scale: commands as tools, tool search, approvals and prompt caching | Proposed |
| [0029](0029-channel-knowledge-and-proactive-ideas.md) | Public channel knowledge and proactive ideas | Proposed |
| [0030](0030-preset-connectors.md) | Preset connectors for vendors' official MCP servers | Proposed |
| [0031](0031-analysis-sandbox.md) | Run Python for analysis in the code sandbox, offline, with files back in the thread | Proposed |
| [0032](0032-hosted-domain-app-hirecarl.md) | Serve hosted Carl on app.hirecarl.com | Superseded by 0033 |
| [0033](0033-one-site-hirecarl.md) | One site: the landing page and the app on hirecarl.com | Accepted |
| [0034](0034-schedule-test-runs-notes-history-webhooks.md) | Schedule test runs, notes, run history and webhook triggers | Proposed |
| [0035](0035-auto-top-up.md) | Optional auto top-up for hosted credits | Proposed |
| [0036](0036-hosted-plan.md) | The hosted plan: $39 a month per workspace | Proposed |
| [0037](0037-plan-gate-and-own-key.md) | The plan gate, the workspace's own AI key, and OpenRouter sign-in | Proposed |
| [0038](0038-task-receipts.md) | Private task receipts | Proposed |
| [0039](0039-web-dashboard.md) | Hosted web dashboard for workspace settings | Proposed |
| [0040](0040-workspace-audit-trail.md) | Audit trail of approvals and setting changes | Proposed |
| [0041](0041-own-oauth-app-for-mcp.md) | Bring your own OAuth app for MCP servers without dynamic registration | Proposed |
| [0042](0042-github-event-triggers.md) | GitHub event triggers for scheduled tasks; Slack message triggers added 2026-12-22 | Proposed |
| [0043](0043-always-allow-from-approval-cards.md) | Always allow from approval cards | Accepted |
| [0045](0045-reset-grants-on-new-sign-in.md) | Reset granted tools when a connection signs in again | Proposed |
| [0046](0046-outside-runs-cannot-write-notes.md) | Runs started by outside content can't write schedule notes | Proposed |
| [0047](0047-skills.md) | Workspace and personal skills | Proposed |
| [0048](0048-office-files-in-the-analysis-sandbox.md) | Make and edit Office files in the analysis sandbox | Proposed |
| [0049](0049-closer-approvals.md) | Grouped email approvals, stale clicks, connection in the audit trail and spreadsheet previews | Proposed |
| [0050](0050-rest-api-connections.md) | Connect any REST API | Proposed |
| [0052](0052-short-intervals-and-watches.md) | Schedules every 5 minutes and watching pages and feeds | Proposed |
| [0053](0053-images-speech-and-transcription.md) | Images and spoken audio | Proposed |
| [0054](0054-cloud-browser.md) | A cloud browser that members can watch and take over | Proposed |
| [0055](0055-public-api.md) | A public API, an MCP server and an OpenAI-compatible endpoint | Proposed |
| [0056](0056-helpers-and-jobs.md) | Helpers inside one task, and jobs that run for days | Proposed |
| [0057](0057-hosted-pages.md) | Pages at a stable link | Proposed |
| [0058](0058-access-levels-and-who-may-use-carl.md) | Read-only sharing of connections, and who may use Carl | Proposed |
| [0059](0059-change-schedules-in-place.md) | Change schedules in place from Slack | Proposed |
| [0060](0060-delete-workspace-data.md) | Let admins delete a workspace's data | Proposed |
| [0061](0061-question-buttons-and-brand-kit.md) | Question buttons and a brand kit | Proposed |
