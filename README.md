<div align="center">
  <img src="apps/web/public/assets/brand/og-v1.png" alt="Pixel Carl, the open-source Viktor alternative: open source, self-host free, your own AI key" width="720" />
  <h1>Carl</h1>
  <p><strong>An AI employee that lives in your Slack.</strong><br />
  The free, open-source alternative to <a href="https://viktor.com">Viktor</a> (viktor.com).</p>
  <p>
    <a href="https://github.com/hirecarl/carl/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/hirecarl/carl?style=flat&logo=github" /></a>
    <a href="LICENSE"><img alt="License: open source" src="https://img.shields.io/badge/license-open%20source-blue" /></a>
    <a href="https://hirecarl.com"><img alt="Hosted version live at hirecarl.com" src="https://img.shields.io/badge/hosted-live-brightgreen" /></a>
  </p>
  <p>
    <a href="https://hirecarl.com">Hosted</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#carl-vs-viktor">Carl vs Viktor</a> ·
    <a href="#contribute">Contribute</a>
  </p>
</div>

<p align="center">
  <img src="docs/assets/carl-demo.gif" alt="Short launch video: give Carl any job, shown as a list of jobs such as reports, outreach, bugs and ops" width="720" />
</p>

Mention `@Carl` in a Slack thread to ask a question, catch up on a conversation, or hand off real work. Carl replies in the same thread. Carl runs on your own AI key, with no token resale when you self-host.

If Carl is useful, please star the repo. It helps other teams find it.

## Why Carl

- **Open source.** Read the code, change it, run it yourself.
- **Self-host for free.** Deploy to your own Cloudflare account and pay only for what you use.
- **Predictable cost.** Bring your own AI key, or use the hosted version with managed AI billed at cost plus 20%.

## Carl vs Viktor

Viktor facts come from viktor.com as of December 2026. "Not public" means the site does not say.

| | Carl | Viktor |
| --- | --- | --- |
| Source code | Open source | Not public |
| Self-hosting | Yes, on Cloudflare | Not public |
| Bring your own AI key | Yes | Not public |
| Managed AI pricing | At cost plus 20% | Credit plans, listed on viktor.com/pricing |
| Where it lives | Slack | Slack, Microsoft Teams, web app |
| Integrations | MCP connections, such as Linear and Tavily, and any REST API | 9,800+ tools, per viktor.com |
| Writes code and opens pull requests | Yes, with the coding add-on | GitHub integration (per viktor.com) |
| Scheduled and recurring tasks | Yes | Yes |

## Quick start

**Hosted:** live at [hirecarl.com](https://hirecarl.com).

**Self-host on Cloudflare:** create your Slack app first (see the [agent setup guide](apps/agent/README.md)), then run:

```sh
git clone https://github.com/hirecarl/carl.git && cd carl
pnpm install
npx wrangler login
npx wrangler secret put SLACK_SIGNING_SECRET
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler queues create carl-jobs && npx wrangler queues create carl-jobs-dlq
pnpm run deploy
```

Or use the deploy button under [Set up Carl](#set-up-carl).

After setup, open Carl in Slack as a workspace admin or owner to get a welcome DM. If you set `CARL_ADMIN_USER_ID`, Carl sends the DM to that member when they open it.

## What Carl does

Mention `@Carl` in a Slack thread to ask a question or catch up on the conversation. Carl replies in the same thread.

Start your request with `fast:`, `deep:`, or `model=provider:id` to choose the model for one reply.

You can also [schedule a reminder or recurring task](apps/agent/README.md#scheduled-tasks).

Save how your team does a job as a [skill](apps/agent/README.md#skills), and Carl follows it whenever it fits. Try `@Carl skill add weekly-report`.

On hosted Carl you can also start tasks from scripts and other AI apps, with a [REST API, an MCP server and an OpenAI-compatible endpoint](apps/agent/README.md#api).

With the [analysis sandbox](apps/agent/README.md#4-enable-coding-and-analysis-on-workers-paid) enabled, ask Carl to turn a summary into a PDF report, a Word document or a slide deck with tables and charts. Carl attaches the file in the thread.

Ask Carl to make an image, change one he made earlier in the thread, or read a text aloud. This needs a Google or OpenAI key for images and a Google key for audio. See [images and audio](apps/agent/README.md#images-and-audio).

With an [address for pages](apps/agent/README.md#publish-web-pages) set, ask Carl to publish a report as a web page. The link stays the same when he updates it. Only your workspace can open it until you approve sharing it with anyone who has the link.

With the [cloud browser](apps/agent/README.md#let-carl-use-websites) enabled, Carl can use a website that has no connection. He asks before he submits anything, and you can watch, take over to sign in, and hand it back.

## Try it

These are the five [launch-day jobs](docs/SCOPE.md#launch-day-jobs). Replace the parts in `<angle brackets>`.

**1. Fix a bug.** Needs the [coding add-on](apps/agent/README.md#4-enable-coding-and-analysis-on-workers-paid) (Workers Paid, GitHub App).

```text
@Carl fix this bug: https://github.com/<owner>/<repo>/issues/<number>
```

Carl makes the change on a new branch, opens a pull request, and posts the link and test result in the thread.

**2. Linear summary.** Needs a [Linear connection](apps/agent/README.md#connect-services-with-mcp).

```text
@Carl summarize this week's Linear issues: what shipped, what is in progress, what is blocked
```

Carl reads your Linear workspace and replies with a text summary in the thread.

For a weekly pulse with a chart, connect GitHub, Stripe or both, then send this. The chart needs the [analysis sandbox](apps/agent/README.md#4-enable-coding-and-analysis-on-workers-paid).

```text
@Carl every Friday at 16:00 use github and stripe: write our weekly pulse with one chart, and say what is missing
```

If you have only one of them, name only that one. Hosted Carl also has a ready-made **Weekly pulse** task on the dashboard.

**3. Scheduled post.**

```text
@Carl every Monday at 9, post a reminder to share last week's wins and this week's priorities
```

Reply `confirm` in the thread to create it. A scheduled task can use up to four connections. Try `@Carl every Monday 9am use linear and github: write a weekly pulse`.

Carl can also watch a public page or feed and only run when it changes: `@Carl watch https://example.com/changelog and tell me what changed`.

To choose a model for this schedule, use `@Carl every Monday at 9 with claude-opus-5-5 post a summary`. The model must be available in your workspace's model settings.

For a temporary schedule, put `until Jan 31` after the time and before the comma. Carl runs it through that date in your Slack time zone.

Use `@Carl schedules` to find the ID of a schedule you created. Change it with `@Carl schedule <id> task: <new task>`, `@Carl schedule <id> time: <new timing>` or `@Carl schedule <id> model <model id|default>`. Reply `confirm` in the preview's thread to save the change.

For a goal that takes days, tell Carl what you want and when it is done, such as `@Carl work on getting a price from all ten suppliers by Jan 31, and spend at most $20`. He posts a plan for you to `confirm`. See [Jobs](apps/agent/README.md#jobs).

**4. Notes to action items.** Needs no integrations.

```text
@Carl turn these notes into action items with an owner and due date for each:
<paste your notes>
```

**5. Research with a table.**

```text
@Carl use tavily to research <topic> and give me a table with sources, attached as a CSV
```

Needs a [Tavily connection](apps/agent/README.md#connect-services-with-mcp) with your own API key. Carl searches the web, answers with source links, and attaches the table as a CSV file.

## Set up Carl

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hirecarl/carl)

- **Self-host on Cloudflare.** Use your own model key. Follow the [agent setup guide](apps/agent/README.md) to create your Slack app, deploy Carl, and optionally enable coding.
- **Upgrade a self-hosted install.** Follow the [upgrade steps](apps/agent/README.md#upgrade-carl).
- **Develop the hosted version.** Run the [web control plane](apps/web/README.md) alongside the [Slack agent](apps/agent/README.md) to work on sign-in, prepaid credits, or usage history.

Slack workspace admins can connect services such as Linear, Notion, GitHub, Stripe, Atlassian, Sentry, PostHog, Intercom, Tavily, Cloudflare, GitLab, incident.io, Plain, Klaviyo, Datadog, Grafana Cloud, Customer.io and Meta Ads. Members can connect their own Gmail, Google Docs and Sheets, Granola, Apollo, Superhuman Docs, Hex, Make, Framer, Webflow and Mercury accounts. [Set up MCP connections](apps/agent/README.md#connect-services-with-mcp), or [connect any REST API](apps/agent/README.md#connect-a-rest-api).

## Contribute

You'll need Node 22.22 or newer and pnpm. If pnpm is unavailable, run `npm i -g corepack && corepack enable` (newer Node versions no longer bundle corepack), or use `npx pnpm@12.10.1` in place of `pnpm`. Sandbox development also needs Docker.

```bash
pnpm install
pnpm check        # format, typecheck, lint, tests, jscpd, knip, dependency-cruiser
```

See the [contribution guide](CONTRIBUTING.md) for pull requests and the [architecture decisions](docs/adr/README.md) for how the project is built. Participation is covered by the [code of conduct](CODE_OF_CONDUCT.md). Use the [security policy](SECURITY.md) to report vulnerabilities privately.

### Repository layout

| Path                                    | What it contains                                                        |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `apps/agent`                            | Slack events, task queue, and Cloudflare Durable Objects                |
| `apps/web`                              | Hosted sign-in, credit purchases, workspace installs, and usage history |
| `packages/core`, `packages/slack`       | Agent loop, domain interfaces, and Slack adapter                        |
| `packages/billing`, `packages/metering` | Prepaid credits, spend limits, prices, and the usage ledger             |
| `packages/github`                       | GitHub App manifest and the coding add-on                               |
| `packages/db`, `packages/config`        | D1 schema and migrations, plus environment validation                   |
| `packages/testing`                      | Shared fixtures and fakes                                               |

## Built in the open

Every design decision is written down in the [architecture decisions](docs/adr/README.md), the [v0.1 scope](docs/SCOPE.md) says what is and is not built, and work happens in public [issues](https://github.com/hirecarl/carl/issues) and pull requests. Carl is open source and stays that way. Hosted version: live at [hirecarl.com](https://hirecarl.com).

[![Star history chart](https://api.star-history.com/svg?repos=hirecarl/carl&type=Date)](https://star-history.com/#hirecarl/carl&Date)

## License

Open source. See [LICENSE](LICENSE). Copyright 2026 David Ch.
