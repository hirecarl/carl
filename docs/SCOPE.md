# Carl v0.1: day-1 scope

Status: **Proposed** (2026-12-02). Owner: Maintainers. Review together, then mark Accepted.

Carl is an open-source AI employee. You tag `@carl` in Slack, he does the work across your tools, and he posts the result in the thread. He runs on Cloudflare and you bring your own model key, or use our hosted version and pay for AI usage at near cost.

This file says **what** Carl does on launch day. The **how** lives in [`docs/adr`](./adr).

## Who it's for

Founders and operators of 1 to 15 person teams who live in Slack. Today they pay Viktor, Lindy or Zapier, or do the work themselves.

## Launch-day jobs

Each of these must work end to end in a fresh workspace, with a written demo prompt in the README.

1. **"Fix this bug."** Tag Carl on a GitHub issue link. He clones the repo in his sandbox, makes the change on a branch, runs the tests and opens a PR. This is the launch video.
2. **"What happened this week?"** Weekly pulse from Linear as a text summary. Stripe, GitHub and the chart are planned.
3. **"Every Monday at 9, post …"** A scheduled report, created from chat.
4. **"Turn these notes into action items."** No integrations needed. This is the 30-second first-run task.
5. **"Research X and give me a table."** Web search and fetch, with sources cited, and a CSV attached.

## Capabilities (v0.1)

| # | Capability | What it means on day 1 | Why (research) |
|---|---|---|---|
| 1 | **Slack, multi-workspace** | Add to Slack (OAuth) on hosted. Self-hosters use the same app manifest. @mention in channels, DMs, and follow-ups in a thread without re-tagging. "Working…" status while he works. Replies in the thread. | Core loop users praise (7 sources) |
| 2 | **Short by default** | Concise answers, a "More detail" button | Verbosity complaint |
| 3 | **Code sandbox** | An isolated Linux container per thread. Runs Python or Node and shell commands, reads and writes files, uses git. Files (CSV, PNG, PDF) are uploaded back to the thread. Sleeps when idle. | Viktor's key differentiator. Launch demo |
| 4 | **GitHub** | A GitHub App the team installs once. Read repos, issues and PRs. Push branches and open PRs. **Never pushes to the default branch and never merges.** | Highest-value engineering job |
| 5 | **Integrations via remote MCP** | Connect any remote MCP server by URL (with OAuth). We ship a curated, tested list of official servers (target: Linear, Notion, Stripe, Sentry, Atlassian; verified during the build). Connections are workspace-wide by default, or private to one person. | Replaces a 9,800-tool catalog with an open standard |
| 6 | **Web** | Search and fetch, with sources cited | Table stakes |
| 7 | **Slack context** | Reads the current thread and recent messages where he is present. Joins the public channels an admin picks, quietly, to learn how the team works | Privacy expectations (HN) |
| 8 | **Memory** | Remembers facts and preferences per workspace and per channel ("remember that our fiscal year starts in April"). Members can see, edit and delete saved facts. Carl also learns short facts from public channels, cites Slack permalinks, and lets members see and forget learned facts. | "Company brain" praise plus forgetting complaints |
| 9 | **Scheduled tasks** | Create, list, pause and delete from chat. Tasks run on a timer, an incoming webhook or selected GitHub events. Carl shows the cost per run and posts results to Slack. | Recurring work (4 sources) |
| 10 | **Approvals** | Each tool is set to Off, Ask or Auto per workspace. Anything that writes outside Slack defaults to **Ask**, with Approve and Reject buttons in the thread. | Security objection, and admins |
| 11 | **Spend limits and usage reports** | No price on any message. The workspace has a balance or cap. Admins set a spend limit per member. Usage report in App Home and the `usage` text command, plus a weekly admin report and alerts at 50%, 80% and 100%. Carl stops cleanly at a limit. See ADR 0011. | #1 complaint about Viktor (11 sources) |
| 12 | **Models** | BYOK: Anthropic, OpenAI, Google, OpenRouter. Admin picks a default model. Hosted runs on our keys, billed from a prepaid balance at cost plus a published fee (ADR 0018). | Business model |
| 13 | **Settings in Slack** | All settings live in Carl's App Home tab: keys, model, integrations, permissions, caps, memory. No separate dashboard. | 1 to 2 clicks, no settings-page days |
| 14 | **Onboarding** | After install, Carl DMs the installer with 3 one-click starter tasks | Viktor posts first too |
| 15 | **Self-host** | A Deploy to Cloudflare button, a Slack app manifest, and setup in under 10 minutes, documented | OSS wedge |
| 16 | **Hosted: paid sign-up** | Sign in with Slack, buy a credit pack ($10, $25 or $50) in Stripe Checkout with Apple Pay, Google Pay or Link, then Add to Slack. Three clicks or fewer after sign-in. No usage without a positive balance; every call reserves its maximum cost first. See ADR 0018. | We never carry a user's cost |
| 17 | **Proactive suggestions** | Sends the installer ideas after learning the workspace and on Mondays. Shares occasional ideas in active public channels. Members can mute them in Slack. | Helps teams find tasks Carl can take on |

## Not in v0.1 (and when)

| Item | When |
|---|---|
| Microsoft Teams | v0.2, week 2. The core is platform-agnostic from day 1 (ADR 0005). |
| Auto top-up from the saved card | v0.2 |
| Email, Discord, iMessage, voice, desktop apps | Not planned |
| Web dashboard for settings | Not planned. The hosted web app handles only sign-up, billing, install linking and a read-only usage page (ADR 0019). |
| Cloud browser you can watch | Later |
| Hosted web apps ("Spaces"), skills marketplace | Not planned |
| SSO, SCIM, audit-log export | Enterprise, later |

## Quality bar (open-source standard)

- TypeScript strict. Lint, typecheck and tests run in CI on every PR. Unit tests plus integration tests on the Workers runtime.
- ADR for every significant decision. CHANGELOG and semantic versioning.
- README with a demo GIF, a 1-click deploy, and setup in under 10 minutes.
- `SECURITY.md` with a threat model for prompt injection and data access. `PRIVACY.md`: what data goes where, retention, and no training on customer data.
- CONTRIBUTING, CODE_OF_CONDUCT, issue and PR templates.
- Secrets are never logged. Every tenant query is scoped by workspace ID and tested.
- Observability: structured logs, and per-task traces (tokens, tools, cost, latency).

## Success measure

Teams that installed Carl and got a useful reply this week (the mission number). Target: 10 external teams by 2026-12-09, which also unlocks the Slack Marketplace submission. GitHub stars are the second measure.
