# Self-host Carl on Cloudflare

You need a Slack workspace where you can install apps, a Cloudflare account with Workers, and a model API key. The base Worker handles Slack conversations. Coding is an optional add-on that requires Workers Paid.

## 1. Create the Slack app

1. In [Slack app settings](https://api.slack.com/apps), choose **Create New App**, then **From a manifest**. Select your workspace and paste [slack-manifest.selfhost.json](slack-manifest.selfhost.json). You'll set up events and interactivity in step 3.
2. Install the app in your workspace. Copy the signing secret from **Basic Information → App Credentials** and the Bot User OAuth Token from **OAuth & Permissions**.
3. In **Basic Information → Display Information**, upload [Carl's icon](public/brand/carl.png). Slack's manifest has no icon field.

## 2. Deploy the Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hirecarl/carl)

CI dry-runs the button on every PR, and maintainers test a real deploy by hand before each launch post.

Enter the Slack signing secret, bot token, and `ANTHROPIC_API_KEY` from the Claude Console. Leave `OPENROUTER_API_KEY` blank unless you plan to use OpenRouter.

For a CLI deploy, run these commands from the repository root. Wrangler prompts you for each secret.

```sh
pnpm install
npx wrangler login
npx wrangler secret put SLACK_SIGNING_SECRET
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put ANTHROPIC_API_KEY
pnpm run deploy
```

If Wrangler reports missing queues, create them and run `pnpm run deploy` again.

```sh
npx wrangler queues create carl-jobs
npx wrangler queues create carl-jobs-dlq
```

Scheduled runs that still need a retry after the third delivery can reach the dead-letter queue. These jobs contain only the job kind, workspace ID, schedule ID, and run timestamp. Carl acknowledges failed messages, channel observations, Slack schedule triggers, approval decisions, and handover decisions when their retries run out. If the Worker stops before acknowledging a delivery, Cloudflare can still dead-letter the original payload. You can [inspect messages](https://developers.cloudflare.com/queues/examples/list-messages-from-dash/) or [purge the queue](https://developers.cloudflare.com/queues/configuration/pause-purge/#purge-queue).

## 3. Connect Slack

Open `https://<worker>.workers.dev/setup` and replace your Slack app manifest with the prefilled JSON. If you prefer to set it up by hand, enable **Event Subscriptions** and **Interactivity & Shortcuts**, paste the two request URLs into those settings, and add the bot events listed in the prefilled manifest. Verify the Events API URL in Slack, then save the settings.

If Carl isn't replying, open **Status** at the top of `/setup`. It shows whether Slack accepts your bot token, whether the configured model key works, and roughly how long ago the last Slack event arrived. If a Worker setting is missing or invalid, the page lists its name. Fix it under **Settings → Variables and Secrets**. Checks can take about a minute to reflect changes.

The manifest requests `channels:read` and `channels:join` and subscribes to `channel_created` and `member_joined_channel`. Reinstall the app after updating an existing manifest, and update `SLACK_BOT_TOKEN` if Slack issues a new token. By installing with learning enabled, you authorize Carl to join the public channels an admin picks in App Home, process recent and new messages with your model provider, and keep short notes with Slack links. Tell your team before enabling it.

Send Carl a DM or invite `@Carl` to a channel and mention it. Carl replies in the thread.

## 4. Enable coding and analysis on Workers Paid

Start Docker. From the repository root, run:

```sh
pnpm deploy:sandbox
```

The command reads the Worker name from the root `wrangler.jsonc` and checks that the queues match. If the Deploy button renamed your queues, copy the root `queues` block to `env.sandbox.queues` in `apps/agent/wrangler.jsonc`. For Deploy button installs, set the Workers Builds deploy command to `pnpm deploy:sandbox` so future builds keep the sandbox binding.

1. Open `/setup`, select **Create GitHub App**, then register the private app on GitHub. Keep it private. Carl trusts every installation of the app you configure.
2. Download the secrets file from the confirmation page. From the repository root for your deployment, run `npx wrangler secret bulk carl-github-secrets.json`, using the path to the downloaded file. You can also save the values as secrets under your Worker's **Settings → Variables and Secrets**. Delete the file after saving the secrets.
3. Follow the install link. Select only repositories where you want Carl to open pull requests. Any member of the Slack workspace can request a PR on those repositories. Slack Connect guests can also mention Carl in shared channels. In GitHub App settings, upload [Carl's icon](public/brand/carl.png) as the app logo. GitHub's manifest has no logo field.
4. Mention Carl with a GitHub repository or issue URL. Carl re-checks repository access, opens a pull request automatically on a new branch, and posts the link and test result in the thread. Default-branch writes and merges are blocked.

The sandbox also lets Carl run Python (pandas, matplotlib, openpyxl and ReportLab) on data from your connected tools and attach charts, spreadsheets, Word documents, slide decks and PDFs to the thread. Ask for a PDF report to combine text, tables and charts in one file. Carl can also edit Office files and fill PDF forms that are in the sandbox, keeping their formatting. Each attachment can be up to 4 MiB, and 4 MiB in total per reply.

Analysis needs no GitHub App. Its scripts run without internet access and get data only from Carl's tool results, and the container is deleted when the reply ends. Sandbox time counts toward the spend limits below. Without the sandbox, Carl tells members how to turn analysis on.

**Cloudflare verification:** The Deploy button flow and running containers on Cloudflare still need a live test.

### Let Carl use websites

Carl can open a website in a cloud browser when no connected service covers it. The browser runs on [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/), which works on Workers Free (10 minutes a day) and Paid (10 hours a month included, then $0.09 an hour). It is off until you add the binding.

1. Add this line to the root `wrangler.jsonc`, or to `env.sandbox` in `apps/agent/wrangler.jsonc` if you deploy with `pnpm deploy:sandbox`:

   ```jsonc
   "browser": { "binding": "BROWSER" },
   ```

2. Deploy. Cloudflare documents no other step or permission for the binding. If the deploy is refused, remove the line and deploy again.
3. Ask Carl to open a public page, for example `@Carl open example.com and send me a screenshot`.

To turn it off, remove the line and deploy again. For local development, add the same line: `wrangler dev` runs a local Chrome, without the live view.

**Watch or take over.** When Carl opens a browser, he sends you a private message with **Watch** and **Take control**. If a site needs a sign-in, a code, a card number or a CAPTCHA, Carl asks you to do that part and press **Hand back to Carl**. He can't see the page until you do. Only the person who asked gets a link, and it opens for one minute.

**Approvals.** Carl reads pages and follows links alone. Before he types, submits, buys, sends or changes anything, he shows you what he will do and waits up to 10 minutes.

**Limits.** A browser stays open for up to 20 minutes, and a workspace can have two open. Its time counts toward the spend limits below and shows as server time on receipts. Sign-ins are gone when the browser closes. Carl doesn't upload or download files in it, and scheduled tasks can't use it. [ADR 0054](../../docs/adr/0054-cloud-browser.md) lists what Carl can't block.

### Publish web pages

Ask Carl for a page, for example `@Carl publish this summary as a page with a chart`, and ask again to change it. The link stays the same. Pages hold text, styles and images, with no scripts or forms. Pages are off until you give them their own address:

1. Choose a host you use for nothing else, best on a domain that serves neither Carl's Worker nor your dashboard. Its domain must be an active zone in your Cloudflare account.
2. In the Cloudflare dashboard, open the agent Worker, then **Settings > Domains & Routes > Add > Custom Domain**, and add that host.
3. Set `CARL_PAGES_URL` to its origin, for example `https://carl-pages.example`, and deploy. Carl refuses a host that is the same as, above or below the host of `CARL_AGENT_URL` or `CARL_WEB_URL`. Hosted mode also needs `CARL_WEB_URL`, where members sign in.
4. Ask Carl for a page and open its link in a private window. It must not show the page.

**Who can open a page.** Full members of your workspace can. On hosted Carl they sign in with Slack. On self-hosted Carl they send `page open <id>` and get a link that works for 15 minutes. Anyone who has that link can use it until then. A page made from a direct message, a private channel or a private connection opens only for its owner until they approve sharing it.

**Public links.** These are off until an admin turns them on with `pages public on`. Then ask Carl to make a page public. He asks the person who requested it to approve that version, and visitors keep seeing that version until a newer one is approved. Turning public links off closes every public page.

| Command                    | What it does                                                                |
| -------------------------- | --------------------------------------------------------------------------- |
| `pages`                    | Lists your pages. Admins see every page, without the titles of private ones |
| `page open <id>`           | Sends you a link that works for 15 minutes                                  |
| `page unshare <id>`        | Ends public access                                                          |
| `page private <id>`        | Leaves only the owner                                                       |
| `page delete <id>`         | Deletes the page and all its versions                                       |
| `pages public on` or `off` | Admins: allows or stops public links                                        |

**Limits.** A page can have 256 KiB of HTML and 1.5 MiB with its images. A member can have 20 pages and a workspace 100. Carl keeps the last 5 versions and deletes a page 90 days after its last update. To limit visits to public pages, add a Cloudflare rate limiting rule on the host. [ADR 0057](../../docs/adr/0057-hosted-pages.md) explains the security design and what it can't prevent.

## 5. Set spend limits or switch to OpenRouter

Set `MONTHLY_CAP_USD` for the workspace and `DEFAULT_MEMBER_LIMIT_USD` for each member. Carl applies both limits to model and sandbox usage.

To switch providers, add an [OpenRouter API key](https://openrouter.ai/keys) as `OPENROUTER_API_KEY`. For a CLI deployment, run `npx wrangler secret put OPENROUTER_API_KEY` from the root. Set `MODEL_PROVIDER=openrouter` and `MODEL_ID` to a [model Carl can price](../../packages/metering/src/prices.ts). Put these settings in the `vars` block of the Wrangler config that deploys your Worker. Keep the root config and both self-host var blocks in `apps/agent/wrangler.jsonc` in sync. For a Deploy button install, edit the configs in the repository Workers Builds uses.

Workspace admins can also change these from Carl's **Home** tab in Slack. They can pick the default model from priced models that have a key, set member limits and the default member limit, and save, replace or remove an Anthropic, OpenAI, Google Gemini or OpenRouter key. Carl checks a key with its provider (a free call that lists models) before saving it. A saved key is encrypted with `MCP_TOKEN_ENCRYPTION_KEY` and takes precedence over the environment key for that provider. Without that secret, Home shows key status only. Home choices override `MODEL_PROVIDER` and `MODEL_ID`. Members see a read-only Home with their own spend.

For local development, put the key and model settings in `apps/agent/.dev.vars` and restart Wrangler. A metered free model for development is `google/gemma-4-31b-it:free`. Free endpoints may log prompts or use them for training. Use non-sensitive Slack messages with those endpoints. [OpenRouter privacy policy](https://openrouter.ai/privacy)

Claude Fable 5.2 and Claude Opus 5.6 are available on your own Anthropic or Amazon Bedrock account, not on hosted credits. They require 30-day prompt retention unless your account is approved for zero data retention. [Anthropic's retention requirements](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements)

## Images and audio

Ask Carl to draw something, then ask for a change in the same thread ("make the background blue"). Ask him to read a text aloud to get an MP3. Carl attaches the file in the thread.

| Key                                   | Images                   | Spoken audio                |
| ------------------------------------- | ------------------------ | --------------------------- |
| `GOOGLE_GENERATIVE_AI_API_KEY`        | `gemini-nano-banana-2.1` | `gemini-3.8-flash-lite-tts` |
| `OPENAI_API_KEY`                      | `gpt-image-2.6-flare`    | none                        |
| Anthropic, Bedrock or OpenRouter only | none                     | none                        |

Set the key as a Worker secret, or save it in App Home. With both, images go to OpenAI if the chat model is OpenAI's, else to Google. Without a suitable key, Carl says the feature is off. No Slack scope or reinstall is needed.

The provider bills each call to your account, and Carl counts it toward the spend limits: about $0.03 to $0.05 an image and $0.02 a minute of speech at [Google](https://ai.google.dev/gemini-api/docs/pricing) and [OpenAI](https://developers.openai.com/api/docs/pricing) list prices on 2026-12-29. One reply can make up to three images and two audio files, within 4 MiB in total.

Carl keeps the images he made in a thread for 7 days (at most 10) so you can ask for changes. He can't edit images that people attach. Speech uses the provider's standard voices and is labeled as AI-generated. More in [ADR 0053](../../docs/adr/0053-images-speech-and-transcription.md).

## Upgrade Carl

1. Check the [agent changelog](CHANGELOG.md) and the changelogs for [core](../../packages/core/CHANGELOG.md), [Slack](../../packages/slack/CHANGELOG.md), and [GitHub](../../packages/github/CHANGELOG.md). Changes on `main` since the last release are in [`.changeset`](../../.changeset). Note the Worker version currently active under **Deployments** in Cloudflare in case you need to roll back.

2. Get the new code from the repository root.

   - If you cloned Carl for CLI deploys, run `git pull --ff-only origin main` from your local `main` branch. If your commits and upstream have diverged, run `git merge FETCH_HEAD` and resolve any conflicts before deploying.
   - If you used the Deploy to Cloudflare button, use the copy Cloudflare created in your GitHub or GitLab account. Start from a clean checkout of the branch Workers Builds deploys. Run these commands to copy upstream's tracked files onto a new branch, even if the two repositories have no shared history.

     ```sh
     git switch -c upgrade-carl
     git fetch https://github.com/hirecarl/carl.git main
     git restore --source=FETCH_HEAD --staged --worktree -- .
     ```

   Review `git diff HEAD` before deploying or committing. The snapshot can replace or remove tracked custom files. Carry forward your changes, including the existing Worker `name` and queue names in root `wrangler.jsonc`, and keep the incoming `migrations` entries. If you use the sandbox, match `env.sandbox.queues` in `apps/agent/wrangler.jsonc` to the root `queues` block.

   Secrets already set on that Worker survive a normal deploy. Wrangler uses `vars` from the deploy config and overwrites dashboard edits by default. Keep your custom values in the config you deploy. [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#source-of-truth)

3. Deploy to the same Worker.

   - For CLI installs, run `pnpm install` from the repository root, then `pnpm run deploy` for the base Worker or `pnpm deploy:sandbox` if you use coding or analysis.
   - For button installs, stage your config edits and any other changes you kept. Review `git diff --cached`, commit, then push or merge into the Workers Builds production branch. Keep its deploy command set to `pnpm deploy:sandbox` if you use the add-on.

   A base deploy leaves the Worker without the sandbox binding, so coding and analysis stop working.

   Self-hosted Carl stores workspace and thread data in SQLite-backed Durable Objects. Cloudflare applies pending class migrations by tag on deploy, and Carl updates its SQLite tables as the objects start. The D1 migrations in `packages/db` are for hosted Carl. [Durable Object migrations](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/#migration-wrangler-configuration)

4. Compare your Slack app's bot scopes and events with the upgraded Worker's prefilled manifest at `/setup` or with [the new self-host manifest](slack-manifest.selfhost.json). If they changed, update **App Manifest** in Slack app settings, keeping your existing request URLs, then reinstall the app in your workspace. If Slack issues a new Bot User OAuth Token, update the Worker's `SLACK_BOT_TOKEN` secret. Send Carl a DM to check that it replies.

5. If you use the coding add-on, compare your GitHub App's permissions and events with [the app defaults](../../packages/github/src/manifest.ts). Update **Permissions & events** in the existing app's settings and approve any new permissions on its installation. For **Issues** and **Pull requests**, follow [GitHub App setup](#github-app-setup) to enable the webhook and set `GITHUB_WEBHOOK_SECRET`.

6. If you need to roll back, select the previous version under the Worker's **Deployments** tab or run `pnpm exec wrangler rollback <version-id>` from the repository root. Rollback leaves Durable Object data as it is. Make sure the older code can read the current data. Cloudflare blocks rollback across Durable Object class migrations or if a queue the target version needs is gone. [Cloudflare rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

## Slack context and memory

Carl learns from the public channels an admin picks in App Home (**Channel learning**) and from public channels someone invites him to. Until an admin picks channels, he learns only where he was invited. He joins quietly and never posts in a channel he joins. Removing a channel from the picker does not make him leave: use `/remove @Carl` in that channel. Carl links back to the Slack messages that support each note. In a channel, tag Carl with `knowledge` to see recent facts or `forget <ID>` to remove a fact from future replies. Use `ideas off` or `ideas on` in a DM or tag Carl with the command in a channel. The setting applies to that DM recipient or channel.

| Setting                    | Default    | What it controls                                                                                                                          |
| -------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `CARL_CHANNEL_LEARNING`    | `true`     | Public channel discovery, backfill, extraction, and recall.                                                                               |
| `CARL_PROACTIVE_IDEAS`     | `true`     | Ideas by DM and in public channels.                                                                                                       |
| `CARL_ADMIN_USER_ID`       | Unset      | Slack member ID for self-hosted ideas DMs and background usage. Without it, Carl charges background usage to the bot and skips ideas DMs. |
| `KNOWLEDGE_MODEL_ID`       | `MODEL_ID` | Model for extraction and ideas. It must have a price in Carl's price table.                                                               |
| `BACKFILL_DAYS`            | `30`       | How far back Carl reads channel history.                                                                                                  |
| `HISTORY_CALLS_PER_MINUTE` | `1`        | Background Slack history calls per workspace per minute. Self-hosters can raise it.                                                       |
| `HISTORY_PAGE_SIZE`        | `15`       | Messages per history request. Self-hosters can raise it.                                                                                  |

The backfill reads top-level messages. Carl also learns from new thread replies as Slack delivers them. Learning and ideas use the workspace's normal spend limits. Use a model provider and route that do not train on your data. See [Slack data and channel knowledge](../../PRIVACY.md).

Reply in a thread and tag `@Carl` to include the original message and recent replies. A new channel mention includes up to 12 preceding messages from that channel. Paste a Slack message link from the same channel to include its thread.

Carl is a Slack agent app (`agent_view` with the `assistant:write` scope), so it has a top-bar entry point and opens in split view next to the channel you're reading. In a one-to-one DM, Carl can include up to 30 recent messages from the channel you're viewing if it has access to that channel. It forgets a viewed channel 30 minutes after Slack last reported it. Opening the Messages tab sets suggested prompts at most every 10 minutes. Press **Stop** while Carl is replying to end the reply early. Carl charges for what the model generated before the stop, never more than the amount it held for the reply.

The manifest subscribes to these bot events: `agent_session_stopped`, `agent_session_title_changed` (acknowledged and ignored), `app_context_changed`, `app_home_opened`, `app_mention`, the four `message.*` events, `app_uninstalled` and `tokens_revoked`. If you set up events by hand, add all of them. See [ADR 0027](../../docs/adr/0027-slack-agent-surfaces.md).

Use these commands in a channel mention or a DM:

- `@Carl remember that we deploy on Tuesdays` saves a fact for that conversation. Carl can use it in new threads there.
- `@Carl memory` lists the saved facts and their IDs.
- `@Carl memory edit 1 we deploy on Fridays` updates fact 1. `@Carl memory delete 1` removes it. Only the person who saved a fact can edit or delete it.

## Workspace instructions

Workspace instructions are a custom prompt that Carl follows for everyone in the workspace, in every reply, scheduled task, connection task and coding task. Use them for tone, format, language and how your team works, for example "Reply in British English" or "Keep summaries to five bullets". They can be up to 3,000 characters.

Workspace admins and owners set them in Carl's App Home under **Workspace instructions**, or in a mention or DM:

- `@Carl instructions` shows them. Anyone in the workspace can use it.
- `@Carl instructions set <text>` replaces them. `@Carl instructions clear` removes them.

Carl adds them after its own rules, so they cannot turn off its safety rules. Content labeled untrusted stays data, and tools keep their approvals. Changing the instructions changes the cached prompt, so the next request in each thread pays one cache write.

## Brand kit

Admins can save a brand kit so the files Carl makes look like yours: a logo, up to 4 colours, a font name and a short note on tone. Carl uses it for documents, decks, PDFs and charts from the analysis sandbox, and mentions the colours and tone when he makes images. Ask for a file without branding to get a plain one.

- On hosted Carl, set it on the dashboard's Instructions page. The logo must be a PNG or JPEG of up to 256 KB and 4,000 pixels a side.
- On self-hosted Carl, set the colours, font and tone in App Home under **Brand kit**. Self-hosted installs can't add a logo yet.

The font applies to Word and PowerPoint files, and shows only where that font is installed. PDFs and charts use Carl's own font. Deleting the workspace's data deletes the kit, and so does uninstalling hosted Carl. See [ADR 0061](../../docs/adr/0061-question-buttons-and-brand-kit.md).

## Who can use Carl

Every full member of the Slack workspace can use Carl by default. Workspace admins and owners can limit this to chosen members, up to 100, in Carl's App Home or, on hosted Carl, on the dashboard's Instructions page. Admins and owners can always use Carl. A schedule owned by a member who was left out pauses, and admins get a message. Slack guests and members from other organizations can't use Carl.

## Skills

A skill is a set of instructions for one kind of task, such as a weekly report. Carl sees each skill's name and description, and reads the rest when a task needs it.

- **Workspace skills** are for everyone. Admins and owners save them. A member can propose one, and Carl DMs the admins to review it.
- **Personal skills** are only for the member who saved them. Admins can't read them.

Ask in your own words, for example "save this as a skill called launch-notes" or "make me a personal skill for my status updates". Carl shows the text and asks before he saves it. You can also use these commands in a mention or DM:

- `@Carl skills` lists the skills you can use, proposals and starter skills. The answer goes only to you.
- `@Carl skill <name>` shows a skill.
- `@Carl skill run <name> <request>` does a task with that skill.
- `@Carl skill add <name>` adds a starter skill to the workspace: `weekly-report`, `meeting-follow-up`, `meeting-prep`, `competitor-scan`, `launch-checklist`, `support-triage`, `incident-summary`, `customer-research` or `decision-memo`.
- `@Carl skill delete <name>` deletes a skill.
- `@Carl skill review <id>`, `skill approve <id>` and `skill reject <id>` are for proposals.

On hosted Carl, the dashboard's **Skills** page can also create, edit and upload skills. Upload a `SKILL.md`, alone or with up to 20 text files. A file can be 32 KB and a whole skill 256 KB. A workspace can have 40 skills, and each member 20 personal ones.

Scheduled tasks can use workspace skills and their creator's personal ones. Scheduled runs can't save or change a skill. A skill can't give Carl a tool, skip an approval or raise a spend limit. See [ADR 0047](../../docs/adr/0047-skills.md).

## Scheduled tasks

Mention `@carl` in Slack or send a DM with `remind me tomorrow at 9am to send the invoice` or `every Monday at 9 post a summary`. Carl shows what will run, where it will post, the next run in your Slack time zone, and an estimated cost. Reply `confirm` or `cancel` in that thread within 30 minutes.

### Short intervals

Use `every 5 minutes check the open alerts` or `every 2 hours post a summary` to repeat a task, from every 5 minutes to every 24 hours. You can add `with <model>` and `until <date>` as for other schedules. The preview shows how many runs that is a day and the most they can cost, and every run posts. Carl skips an interval run while the one before it is still going.

### Watch a page or feed

Send `@carl watch https://example.com/changelog and tell me what changed`, then reply `confirm`. Carl checks the address every hour, or as often as you say: `watch https://example.com/feed.xml every 15 minutes and summarize new posts`. The shortest interval is 5 minutes.

A check without a change costs nothing and posts nothing. For an RSS or Atom feed, a change is a new entry. For a page, Carl compares the text a visitor reads, so scripts and markup don't count. The first check, made when you confirm, saves what the address holds and reports nothing. Each change starts one charged run, at most 10 an hour. What Carl read is untrusted data, so writes in that run need your approval.

The address must be public HTTPS, without a user name or password, and serve a web page, plain text or a feed of up to 1 MiB. Pages that show their content only with JavaScript can't be watched. After three failed checks in a row Carl sends you one DM and checks less often until the address works again. A workspace can watch 20 addresses.

`schedules`, `schedule pause|resume|delete <id>`, `schedule <id> until <date>`, handover and followers work as for other schedules. `schedule run <id>` starts a run with what the last check saw. People who can see the schedule can see the address.

### Times, connections and models

Use `every Monday at 9am use linear and github: write a weekly pulse` to include both connections. A schedule can use up to four connections. If any is private, send the Slack request in your DM with Carl and the results will post there. In the dashboard, select the connections when you set up the task. If access to any saved connection is lost, Carl pauses the schedule and DMs its owner.

Use `every Monday at 9 with claude-opus-5-5 post a summary` to pick a model for one schedule. Put the model after the time and before any `until` date. Choose an available ID from the workspace's model settings. You can use `anthropic:claude-opus-5-5` to specify the provider. If you want Carl to flag an unavailable ID, write `with model=claude-opus-5-5`. An unmatched `with <id>` stays in the task text. Omit the model to use the workspace default at run time.

Long chat and connection replies open with a short answer. Workspace instructions can set a different format. When a scheduled run starts a new thread and finishes with a public summary, Carl adds it to the channel post. One-off reminders and runs that resume after approval keep their original posts.

To stop a recurring task on a date, use `every weekday at 9am until Jan 31, post a summary`. You can use `YYYY-MM-DD`, `Jan 31`, `January 31`, or `31 Jan`. Month names also work with a year. If you omit the year, Carl uses the next matching date in your Slack time zone. The date must be within two years and allow at least one run. The preview, `schedules`, and `schedule runs <id>` show the date. After its last scheduled run, the task is done and its webhook stops accepting runs.

Use `@carl schedules` to see schedules you created and schedules that post to the current channel. Workspace admins and owners can see all schedules. The creator or a workspace admin or owner can use `@carl schedule run|pause|resume|delete <id>`. Charges count toward the creator's limits. If Carl pauses a schedule for a spending limit, address the limit before resuming. Mention `@carl` when starting a follow-up under a scheduled post in a new thread.

If a schedule has no followers and nobody replies or reacts, Carl DMs the creator after 14 successful timer runs that are each at least a day old. The schedule keeps running.

Use `@carl schedule follow <id>` to get each final result by DM after it posts to the destination channel. A schedule can have up to 20 followers. You need to be a full workspace member with access to the channel. Schedules that post to DMs or use private connections can't be followed. Carl's current Slack permissions can't verify private channel access.

DM Carl `schedules` to see which IDs you follow. Use `schedule unfollow <id>` to stop the DMs. Carl checks access before each delivery and removes followers whose access it can't confirm. The schedule owner still pays for runs, and following gives you no permission to manage the schedule.

The creator or a workspace admin or owner can also use `@carl schedule <id> until <date>` or `@carl schedule <id> no end date`. A paused schedule still needs `schedule resume <id>`. If the end date leaves no future runs, change or clear it to continue the schedule.

Use `@carl schedule <id> handover @member` to offer a schedule to another member. The recipient needs access to every connection the schedule uses. Carl sends them a DM with the schedule details and an Accept button. The offer expires after seven days. Use `@carl schedule <id> handover cancel` to cancel it. When the recipient accepts, Carl charges new runs to them and revokes any existing webhook URL. They can get a new URL with `@carl schedule webhook <id>`. Paused schedules still need to be resumed.

Carl cannot verify access to private Slack channels with its current permissions. Schedules that post there cannot be handed over.

If Slack confirms that a schedule owner is deactivated, Carl fails the run, pauses active schedules, and DMs up to five other workspace admins. The DM gives the handover command when Carl can verify the destination, or asks admins to recreate or delete the schedule. Finished schedules stay done.

After `confirm`, Carl runs a recurring or webhook schedule once as a test in the same thread. The test run is charged like a normal run. It can use read tools, but Carl refuses tools that change other systems and explains what a real run would do. Carl skips the test for one-off reminders and for coding requests.

Each run can read short notes that the previous run saved, up to 2,000 characters, so a weekly report can say what changed since last week. `@carl schedule runs <id>` lists the last 10 runs with their time, trigger, outcome, cost and a link to the thread. If the hourly limit caused Carl to skip GitHub events or Slack messages in the last 30 days, it shows how many it skipped and when.

### Webhook triggers

Webhooks need `CARL_AGENT_URL` set to the agent Worker's public HTTPS origin. Start a schedule with `@carl on webhook summarize the Linear issue in the payload use linear`, or give a timed schedule a URL as well with `@carl schedule webhook <id>`. Carl sends the URL only to you, by DM, and shows it once. It stores only a hash of the secret. Run `schedule webhook <id>` again to replace the URL. The old URL stops working right away. `schedule webhook delete <id>` removes the URL from a timed schedule. The creator or a workspace admin or owner can manage webhooks.

Each `POST` with `Content-Type: application/json` and a body of up to 16 KiB starts a run. A schedule accepts up to 10 runs an hour. Carl returns `202` when it queues a run, `404` for an unknown URL, `409` while the schedule is paused, and `429` with `Retry-After` over the limit. The run gets the body as untrusted data, never as instructions, so every write tool needs the creator's approval by DM. Runs are charged to the creator and count toward the creator's limits.

To act on Linear events, create a webhook schedule as above, then paste the URL into Linear under **Settings → API → Webhooks** and choose the events. Other apps that post JSON webhooks work the same way. Generic webhook schedules authenticate requests with the URL. Replace it if it leaks.

### GitHub event triggers

Once the [GitHub App webhook](#github-app-setup) is set up, send one of these requests in Slack for a repository the installation can access.

- `@carl on github issue opened in acme/api label bug: summarize the issue`
- `@carl on github issue labeled needs triage in acme/api: summarize the issue`
- `@carl on github pr opened in acme/api: summarize the pull request`

To filter new issues by label, use `label bug:` or `label bug,` before the task, or wrap the label in double quotes, as in `label "needs triage"`. Issue-labeled requests match the label just added. Reply `confirm` to save the schedule. The first run waits for a matching event. Each schedule accepts up to 10 runs an hour and charges its creator. Carl passes the event as untrusted data, so writes require the creator's approval. If you rename or transfer the repository, recreate the schedule with its new `owner/repo`.

Put the model before the colon. If you also filter new issues by label, quote the label, as in `@carl on github issue opened in acme/api label "bug" with claude-opus-5-5: summarize the issue`.

### Slack message triggers

Send `@carl on message "deploy failed" in #alerts: summarize the failed deploy` and reply `confirm`. Pick the channel from Slack's channel picker so the request contains a channel link. Choose a public channel in your workspace and invite Carl first. To choose a model, put `with <model>` before the colon.

The first run waits for a matching top-level message. Matching ignores case and extra whitespace. Messages from bots, thread replies, messages that mention Carl and messages in Slack Connect channels are skipped. Each schedule accepts up to 10 runs per hour, charged to its creator. Carl passes the triggering message as untrusted data, so writes need the creator's approval. That includes connection tools an admin set to `allow`, unless the server marks the tool read-only. Webhook and GitHub runs work the same way.

## Connect services with MCP

Set `CARL_AGENT_URL` to the agent Worker's public HTTPS origin and add `MCP_TOKEN_ENCRYPTION_KEY` as a Worker secret in the same environment. Generate the dedicated key with `openssl rand -base64 32`. In local development you can set both values in `.dev.vars` and use `http://localhost:8787` or `http://127.0.0.1:8787` as the agent origin. Set `MCP_ALLOW_PRIVATE_HOSTS=true` only when testing against a local or private MCP server.

If a custom MCP server requires an OAuth app registered in your tenant, open **Connections** and choose **Use your own OAuth app**. On hosted Carl, look under **Add any MCP server** in the dashboard. On a self-hosted deployment, use Carl's **Home** tab in Slack. Register the redirect URL shown in the form with your provider. Enter the client ID and, for a confidential client, the client secret. If the provider requires specific scopes, enter them separated by spaces. Save the app and follow the sign-in link. Carl encrypts the saved credentials and deletes them when you disconnect the server. Keep the client secret in the form and out of Slack messages.

A Slack workspace admin or owner can run `@Carl connect <preset>` or `@Carl connect https://your-server.example/mcp as reports`. Add `private` to restrict access to your Slack account. Open Carl's DM link within 15 minutes. Carl posts workspace tool lists in the original thread and sends private tool lists by DM. App Home lists the presets that aren't connected yet.

Each preset uses the vendor's official remote MCP server. Carl runs the read tools listed in `packages/core/src/mcp/presets.ts` without asking; every other tool asks a member to approve each call.

| Preset          | Command                                       | Sign-in                | Setup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------- | --------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linear          | `connect linear`                              | OAuth                  | Choose read-only access on Linear's consent screen.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Tavily          | `connect tavily`                              | API key                | Paste an API key from [app.tavily.com](https://app.tavily.com). Tavily bills your key for tool usage.                                                                                                                                                                                                                                                                                                                                                                                                |
| GitHub          | `connect github`                              | Personal access token  | Create a [token](https://github.com/settings/tokens) with read access to the repositories Carl may read. Carl uses GitHub's read-only endpoint, `https://api.githubcopilot.com/mcp/readonly`, so it can't write even if the token allows it. GitHub's MCP OAuth needs an app registered per host, so the preset takes a token. Enterprise Managed Users need personal access tokens enabled by their enterprise. [Docs](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md) |
| Notion          | `connect notion`                              | OAuth                  | Approve access on Notion's consent screen. Carl reads what the approving member can see in Notion. [Docs](https://developers.notion.com/guides/mcp/get-started-with-mcp)                                                                                                                                                                                                                                                                                                                             |
| Stripe          | `connect stripe`                              | Agent API key          | Create a [restricted key](https://dashboard.stripe.com/apikeys) for agent access with read permissions only. Stripe stops accepting other key types on the MCP server on January 11, 2027. An admin can turn MCP access off for the account in Stripe's Dashboard. [Docs](https://docs.stripe.com/mcp)                                                                                                                                                                                               |
| Atlassian       | `connect atlassian` (or `jira`, `confluence`) | OAuth                  | An Atlassian organization admin must first add Carl's domain (the host of `CARL_AGENT_URL`) under **Admin > Connectors > Atlassian MCP server**. [Docs](https://support.atlassian.com/security-and-access-policies/docs/control-atlassian-rovo-mcp-server-settings/)                                                                                                                                                                                                                                 |
| Sentry          | `connect sentry`                              | OAuth                  | Approve access on Sentry's consent screen. Carl reads the organizations and projects the approving member can see. [Docs](https://docs.sentry.io/product/sentry-mcp/)                                                                                                                                                                                                                                                                                                                                |
| PostHog         | `connect posthog`                             | OAuth                  | Approve access on PostHog's consent screen, for US or EU Cloud. Carl runs product analytics reads without asking, including read-only SQL. [Docs](https://posthog.com/docs/model-context-protocol)                                                                                                                                                                                                                                                                                                   |
| Granola         | `connect granola`                             | OAuth                  | Always private to the member who connects it. Approve access on Granola's consent screen. Transcripts need a paid Granola plan. [Docs](https://docs.granola.ai/help-center/sharing/integrations/mcp)                                                                                                                                                                                                                                                                                                 |
| Intercom        | `connect intercom`                            | OAuth                  | Approve access on Intercom's consent screen. This preset is for US-hosted workspaces; for an EU workspace, run `connect https://mcp.eu.intercom.com/mcp as intercom-eu`. [Docs](https://developers.intercom.com/docs/guides/mcp)                                                                                                                                                                                                                                                                     |
| HubSpot         | `connect hubspot`                             | OAuth (registered app) | Needs `MCP_HUBSPOT_CLIENT_ID` and `MCP_HUBSPOT_CLIENT_SECRET` (see below). Members choose the access to grant at install. Carl reads CRM records, owners, lists and conversations the approving member can see. [Docs](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server)                                                                                                                                                          |
| Asana           | `connect asana`                               | OAuth (registered app) | Needs `MCP_ASANA_CLIENT_ID` and `MCP_ASANA_CLIENT_SECRET` (see below). The member picks one Asana workspace at sign-in. `search_tasks` needs a paid Asana plan. [Docs](https://developers.asana.com/docs/integrating-with-asanas-mcp-server)                                                                                                                                                                                                                                                         |
| Gmail           | `connect gmail`                               | OAuth (registered app) | Needs `MCP_GOOGLE_CLIENT_ID` and `MCP_GOOGLE_CLIENT_SECRET` (see below). Always private to the member who connects it. Uses Google's `/mcp/v1self` endpoint, which leaves out sending, replying and forwarding because Carl can't show Google's approval form. [Docs](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server)                                                                                                                                                 |
| Google Calendar | `connect google-calendar` (or `gcal`)         | OAuth (registered app) | Same Google client as Gmail. Always private. [Docs](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server)                                                                                                                                                                                                                                                                                                                                                                |
| Google Drive    | `connect google-drive` (or `gdrive`)          | OAuth (registered app) | Same Google client as Gmail. Always private. [Docs](https://developers.google.com/workspace/drive/api/guides/configure-mcp-server)                                                                                                                                                                                                                                                                                                                                                                   |
| ClickUp         | `connect clickup`                             | OAuth                  | Approve access on ClickUp's consent screen. Carl reads the tasks, docs and chat the approving member can see. [Docs](https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server)                                                                                                                                                                                                                                                                                              |
| monday.com      | `connect monday-com`                          | OAuth                  | Carl isn't one of monday.com's pre-approved clients, so the first sign-in asks a monday.com account admin to approve the connection and its redirect URL. [Docs](https://developer.monday.com/api-reference/docs/mcp-dynamic-client-registration)                                                                                                                                                                                                                                                    |
| Airtable        | `connect airtable`                            | OAuth                  | Approve access on Airtable's consent screen. Carl reads the bases the approving member can see. An organization admin can limit MCP access. [Docs](https://airtable.com/developers/agents/mcp/getting-started)                                                                                                                                                                                                                                                                                       |
| Attio           | `connect attio`                               | OAuth                  | Approve access on Attio's consent screen. Carl reads the records, notes, emails and calls the approving member can see, including read-only SQL reports. [Docs](https://docs.attio.com/mcp/overview)                                                                                                                                                                                                                                                                                                 |
| Vercel          | `connect vercel`                              | OAuth                  | Approve access on Vercel's consent screen and choose the teams Carl may read. Environment variables and deployment files ask before each read. [Docs](https://vercel.com/docs/agent-resources/vercel-mcp)                                                                                                                                                                                                                                                                                            |
| Amplitude       | `connect amplitude`                           | OAuth                  | Approve access on Amplitude's consent screen. This preset is for the US data center; for an EU project, run `connect https://mcp.eu.amplitude.com/mcp as amplitude-eu`. [Docs](https://amplitude.com/docs/amplitude-ai/amplitude-mcp)                                                                                                                                                                                                                                                                |
| Mixpanel        | `connect mixpanel`                            | OAuth                  | Approve access on Mixpanel's consent screen. An organization admin may need to turn on MCP access. This preset is for US data residency; for EU or India, run `connect https://mcp-eu.mixpanel.com/mcp as mixpanel-eu` or `connect https://mcp-in.mixpanel.com/mcp as mixpanel-in`. [Docs](https://docs.mixpanel.com/docs/mcp)                                                                                                                                                                       |
| Supabase        | `connect supabase`                            | OAuth                  | Approve access on Supabase's consent screen and choose the organization. SQL, Edge Function source and API keys ask before each use. [Docs](https://supabase.com/docs/guides/ai-tools/mcp)                                                                                                                                                                                                                                                                                                           |
| Neon            | `connect neon`                                | OAuth                  | Approve access on Neon's consent screen. Carl reads projects, branches and databases; SQL, logs and anything that returns a password ask. [Docs](https://neon.com/docs/ai/neon-mcp-server)                                                                                                                                                                                                                                                                                                           |
| Miro            | `connect miro`                                | OAuth                  | Approve access on Miro's consent screen and choose the team. On Enterprise plans a company admin turns on MCP first. [Docs](https://developers.miro.com/docs/connecting-to-miro-mcp)                                                                                                                                                                                                                                                                                                                 |
| Todoist         | `connect todoist`                             | OAuth                  | Always private to the member who connects it. Approve access on Todoist's consent screen. [Docs](https://www.todoist.com/help/todoist/todoist-and-ai/connect-todoist-to-an-ai-assistant-xMSzFfHng)                                                                                                                                                                                                                                                                                                   |
| Close           | `connect close-crm`                           | OAuth                  | Approve access on Close's consent screen and choose the organization. Requests name it as "Close CRM" or "close.com". [Docs](https://developer.close.com/mcp)                                                                                                                                                                                                                                                                                                                                        |
| Pipedrive       | `connect pipedrive`                           | OAuth                  | Approve access on Pipedrive's consent screen. Synced mail asks before each read. [Docs](https://support.pipedrive.com/en/article/mcp)                                                                                                                                                                                                                                                                                                                                                                |
| Fireflies       | `connect fireflies`                           | OAuth                  | Always private to the member who connects it. Approve access on Fireflies' consent screen. [Docs](https://docs.fireflies.ai/getting-started/mcp-configuration)                                                                                                                                                                                                                                                                                                                                       |
| Calendly        | `connect calendly`                            | OAuth                  | Always private to the member who connects it. Approve access on Calendly's consent screen. [Docs](https://developer.calendly.com/docs/mcp/calendly-mcp-server)                                                                                                                                                                                                                                                                                                                                       |
| Cloudflare      | `connect cloudflare`                          | OAuth                  | Choose an account and approve permissions on Cloudflare's consent screen. Carl can look up accounts, DNS records, Worker names and docs. Other tools ask before each use. [Docs](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/#available-tools)                                                                                                                                                                                                 |
| GitLab          | `connect gitlab`                              | OAuth                  | Connect a GitLab.com account. Carl can look up projects, groups, work items, merge requests and releases. [Docs](https://docs.gitlab.com/user/model_context_protocol/mcp_server/)                                                                                                                                                                                                                                                                                                                    |
| incident.io     | `connect incident-io`                         | OAuth                  | Carl can look up incident statistics, post-incident tasks and on-call schedules. [Docs](https://docs.incident.io/ai/remote-mcp)                                                                                                                                                                                                                                                                                                                                                                      |
| Plain           | `connect plain-support`                       | OAuth                  | Choose your workspace on Plain's consent screen. Customer conversations ask before each read. [Docs](https://plain.com/docs/integrations/mcp-server)                                                                                                                                                                                                                                                                                                                                                 |
| Apollo          | `connect apollo-io`                           | OAuth                  | Always private to the member who connects it. Paid company search, enrichment and mail tools ask before use. [Docs](https://docs.apollo.io/docs/apollo-mcp)                                                                                                                                                                                                                                                                                                                                          |
| Klaviyo         | `connect klaviyo`                             | OAuth                  | Sign in as a Klaviyo Owner, Admin or Manager. Carl can look up campaign and flow performance, lists, segments, metrics and catalog items. [Docs](https://developers.klaviyo.com/en/docs/connect_to_the_klaviyo_mcp_server)                                                                                                                                                                                                                                                                           |
| Superhuman Docs | `connect coda-docs`                           | OAuth                  | Always private to the member who connects it. You can refer to it as Coda Docs in requests. [Docs](https://help.superhuman.com/hc/en-us/articles/46210076980365-Connect-to-the-Superhuman-Docs-MCP)                                                                                                                                                                                                                                                                                                  |
| Hex             | `connect hex-tech`                            | OAuth                  | Always private to the member who connects it. Sign in with the Explorer role or higher. [Docs](https://learn.hex.tech/docs/api-integrations/mcp-server)                                                                                                                                                                                                                                                                                                                                              |
| Make            | `connect make-com` or `connect make.com`      | OAuth                  | Private to the member who connects it. Choose an organization and scopes during sign-in. Mention make.com in requests. Scenario runs work on every plan. Management tools require a paid plan. [Docs](https://help.make.com/make-mcp-server)                                                                                                                                                                                                                                                         |
| Framer          | `connect framer`                              | OAuth                  | Private to the member who connects it. Carl uses that member’s Framer permissions. [Docs](https://www.framer.com/help/articles/getting-started-with-framer-mcp/)                                                                                                                                                                                                                                                                                                                                     |
| Google Docs     | `connect google-docs`                         | OAuth (registered app) | Always private. [Docs](https://developers.google.com/workspace/docs/api/guides/configure-mcp-server)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Google Sheets   | `connect google-sheets`                       | OAuth (registered app) | Always private. [Docs](https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server)                                                                                                                                                                                                                                                                                                                                                                                               |
| Google Slides   | `connect google-slides`                       | OAuth (registered app) | Always private. [Docs](https://developers.google.com/workspace/slides/api/guides/configure-mcp-server)                                                                                                                                                                                                                                                                                                                                                                                               |
| BigQuery        | `connect bigquery`                            | OAuth (registered app) | Always private. Members also need the IAM roles in the guide. [Docs](https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp)                                                                                                                                                                                                                                                                                                                                                                   |
| Webflow         | `connect webflow`                             | OAuth                  | Always private. Every tool asks. [Docs](https://developers.webflow.com/mcp/reference/overview)                                                                                                                                                                                                                                                                                                                                                                                                       |
| Wix             | `connect wix`                                 | OAuth                  | Always private. Every tool asks. [Docs](https://dev.wix.com/docs/api-reference/articles/ai-tools/wix-mcp/about-the-wix-mcp)                                                                                                                                                                                                                                                                                                                                                                          |
| PayPal          | `connect paypal`                              | OAuth                  | Always private. Every tool asks. [Docs](https://developer.paypal.com/ai-tools/mcp-server)                                                                                                                                                                                                                                                                                                                                                                                                            |
| Typeform        | `connect typeform`                            | OAuth                  | EU accounts connect `https://api.eu.typeform.com/mcp` by URL. [Docs](https://www.typeform.com/developers/mcp/)                                                                                                                                                                                                                                                                                                                                                                                       |
| Luma            | `connect luma`                                | OAuth                  | Always private. Every tool asks. [Docs](https://help.luma.com/p/mcp)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Mercury         | `connect mercury-bank`                        | OAuth                  | Always private. [Docs](https://docs.mercury.com/docs/supported-tools-on-mercury-mcp)                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Brex            | `connect brex`                                | OAuth                  | Always private. An account admin accepts Brex’s API terms first. [Docs](https://developer.brex.com/docs/mcp)                                                                                                                                                                                                                                                                                                                                                                                         |
| Slite           | `connect slite`                               | OAuth                  | [Docs](https://slite.com/help/oXj1LxWD_9C16R/Slite-MCP-Tools)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Customer.io     | `connect customer-io`                         | OAuth                  | A workspace admin turns on MCP first. [Docs](https://docs.customer.io/ai/mcp/get-started/)                                                                                                                                                                                                                                                                                                                                                                                                           |
| Zapier          | `connect zapier`                              | Access token           | Always private. Paste a connection token from mcp.zapier.com. [Docs](https://docs.zapier.com/mcp/get-started/authentication)                                                                                                                                                                                                                                                                                                                                                                         |
| Instantly       | `connect instantly-ai`                        | OAuth                  | Every tool asks. [Docs](https://developer.instantly.ai/mcp/introduction)                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Meta Ads        | `connect meta-ads`                            | Access token           | Paste a system user token with the Employee role. [Docs](https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-get-started)                                                                                                                                                                                                                                                                                                                     |
| Semrush         | `connect semrush`                             | OAuth                  | Every tool asks. [Docs](https://developer.semrush.com/api/v4/semrush-mcp/server-setup)                                                                                                                                                                                                                                                                                                                                                                                                               |
| Ahrefs          | `connect ahrefs`                              | OAuth                  | Every tool asks. [Docs](https://docs.ahrefs.com/mcp/docs/introduction)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Gusto           | `connect gusto-payroll`                       | OAuth                  | Always private. Every tool asks. Needs admin permission in Gusto. [Docs](https://gusto.com/product/integrations/gusto-mcp)                                                                                                                                                                                                                                                                                                                                                                           |
| Help Scout      | `connect help-scout`                          | OAuth                  | Always private. Every tool asks. [Docs](https://docs.helpscout.com/article/1779-connect-your-ai-agent-with-help-scout-to-search-conversations-and-pull-reports)                                                                                                                                                                                                                                                                                                                                      |
| Clay            | `connect clay-gtm`                            | OAuth                  | Every tool asks. [Docs](https://university.clay.com/docs/connect-to-clay-mcp)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Pylon           | `connect pylon-support`                       | OAuth                  | EU workspaces connect `https://mcp.eu.usepylon.com` by URL. [Docs](https://docs.usepylon.com/pylon-docs/integrations/pylon-mcp)                                                                                                                                                                                                                                                                                                                                                                      |
| Jotform         | `connect jotform`                             | OAuth                  | Always private. Every tool asks. [Docs](https://www.jotform.com/developers/mcp/)                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Tally           | `connect tally-forms`                         | OAuth                  | Every tool asks. [Docs](https://developers.tally.so/api-reference/mcp)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| beehiiv         | `connect beehiiv`                             | OAuth                  | Every tool asks. [Docs](https://www.beehiiv.com/support/article/39255979546263-getting-started-with-the-beehiiv-mcp)                                                                                                                                                                                                                                                                                                                                                                                 |
| Basecamp        | `connect basecamp`                            | OAuth                  | Every tool asks. [Docs](https://basecamp.com/agents)                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Fathom          | `connect fathom-notetaker`                    | OAuth                  | Always private. Every tool asks. [Docs](https://developers.fathom.ai/mcp-docs)                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Lucid           | `connect lucidchart`                          | OAuth                  | Always private. Every tool asks. [Docs](https://help.lucid.co/hc/en-us/articles/42578801807508-Integrate-Lucid-with-AI-tools-using-the-Lucid-MCP-server)                                                                                                                                                                                                                                                                                                                                             |
| Contentful      | `connect contentful`                          | OAuth                  | Every tool asks. A space admin installs Contentful’s MCP app first. [Docs](https://www.contentful.com/developers/docs/tools/mcp-server/)                                                                                                                                                                                                                                                                                                                                                             |
| Sanity          | `connect sanity-io`                           | OAuth                  | Every tool asks. [Docs](https://www.sanity.io/docs/ai/mcp-server)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Paddle          | `connect paddle-billing`                      | OAuth                  | Every tool asks. [Docs](https://developer.paddle.com/sdks/ai/paddle-mcp)                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Resend          | `connect resend-email`                        | OAuth                  | Every tool asks. [Docs](https://resend.com/docs/mcp-server)                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Brevo           | `connect brevo`                               | OAuth                  | Every tool asks. [Docs](https://developers.brevo.com/docs/mcp-protocol)                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Datadog         | `connect datadog`                             | Access token           | US1 organizations. Paste a personal or service access token. [Docs](https://docs.datadoghq.com/mcp_server/setup/)                                                                                                                                                                                                                                                                                                                                                                                    |
| Grafana Cloud   | `connect grafana`                             | OAuth                  | [Docs](https://grafana.com/docs/grafana-cloud/ai-tools/mcp-servers/cloud-mcp/)                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Netlify         | `connect netlify`                             | OAuth                  | Always private. Every tool asks. [Docs](https://docs.netlify.com/build/build-with-ai/netlify-mcp-server/)                                                                                                                                                                                                                                                                                                                                                                                            |
| Railway         | `connect railway-app`                         | OAuth                  | Always private. Every tool asks. [Docs](https://docs.railway.com/ai/mcp-server)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| PlanetScale     | `connect planetscale`                         | OAuth                  | [Docs](https://planetscale.com/docs/connect/mcp)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Prisma          | `connect prisma`                              | OAuth                  | Always private. Every tool asks. [Docs](https://www.prisma.io/docs/ai/mcp-tools)                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Buildkite       | `connect buildkite`                           | OAuth                  | [Docs](https://buildkite.com/docs/apis/mcp-server/tools)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Honeycomb       | `connect honeycomb-io`                        | OAuth                  | EU teams connect `https://mcp.eu1.honeycomb.io/mcp` by URL. [Docs](https://docs.honeycomb.io/integrations/mcp/tools)                                                                                                                                                                                                                                                                                                                                                                                 |
| Axiom           | `connect axiom-co`                            | OAuth                  | EU organizations connect `https://mcp.eu.axiom.co/mcp` by URL. [Docs](https://axiom.co/docs/console/intelligence/mcp-server/tools)                                                                                                                                                                                                                                                                                                                                                                   |
| Better Stack    | `connect better-stack`                        | OAuth                  | [Docs](https://betterstack.com/docs/mcp/tools/)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Postman         | `connect postman-api`                         | OAuth                  | Always private. Every tool asks. [Docs](https://learning.postman.com/docs/developer/postman-api/postman-mcp-server/overview/)                                                                                                                                                                                                                                                                                                                                                                        |
| LaunchDarkly    | `connect launchdarkly`                        | OAuth                  | Every tool asks. [Docs](https://launchdarkly.com/docs/home/getting-started/mcp-hosted)                                                                                                                                                                                                                                                                                                                                                                                                               |
| Shortcut        | `connect shortcut-app`                        | OAuth                  | Every tool asks. [Docs](https://www.shortcut.com/help/integrations/mcp-server/)                                                                                                                                                                                                                                                                                                                                                                                                                      |

Some apps have no preset. Figma, Canva, Square, Ramp, Gamma and Dropbox accept only clients they have approved. Salesforce, Box, Zoom, Gong, DocuSign, Xero and PagerDuty need an app registered in your own account: connect their server by URL and choose **Use your own OAuth app**. Microsoft 365 needs an Entra app registration. [ADR 0030](../../docs/adr/0030-preset-connectors.md#addendum-2026-12-29-46-more-presets) lists the rest.

### Presets that need a registered OAuth app

HubSpot, Asana and Google offer no dynamic client registration, so the operator registers one OAuth app with each vendor and gives Carl its client ID and secret. Hosted Carl registers its own apps; self-hosters register theirs. Use `<CARL_AGENT_URL>/mcp/callback` as the app's redirect URL. It is the same for every Slack workspace. Without a vendor's pair of variables, its presets reply that they aren't set up on this deployment, and App Home lists them as not set up.

| Vendor  | Variables                                            | Register the app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HubSpot | `MCP_HUBSPOT_CLIENT_ID`, `MCP_HUBSPOT_CLIENT_SECRET` | In HubSpot, go to **Development > MCP Connectors > Create MCP connector** and add the redirect URL. [Docs](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-a-custom-mcp-connector)                                                                                                                                                                                                                                                                                                                                                 |
| Asana   | `MCP_ASANA_CLIENT_ID`, `MCP_ASANA_CLIENT_SECRET`     | In the [developer console](https://app.asana.com/0/my-apps), create an app of type **MCP app**, add the redirect URL under **OAuth**, and choose the workspaces under **Manage distribution**. [Docs](https://developers.asana.com/docs/integrating-with-asanas-mcp-server)                                                                                                                                                                                                                                                                                      |
| Google  | `MCP_GOOGLE_CLIENT_ID`, `MCP_GOOGLE_CLIENT_SECRET`   | In a Google Cloud project, enable the Gmail, Calendar, Drive, Docs, Sheets, Slides and BigQuery APIs you want, with their MCP services (`gmailmcp`, `calendarmcp`, `drivemcp`, `docsmcp`, `sheetsmcp`, `slidesmcp`; BigQuery’s is part of its API). Create a **Web application** OAuth client with the redirect URL and select **Use this client for an AI-powered agent**. An external app needs Google's verification; Gmail's restricted scopes also need a security assessment. [Docs](https://developers.google.com/workspace/guides/configure-mcp-servers) |

Save each value as a Worker secret, for example `npx wrangler secret put MCP_GOOGLE_CLIENT_SECRET`. In local development, set them in `.dev.vars`.

Only one connection per preset fits in a Slack workspace, so a Google preset serves the one member who connected it.

A connection the workspace shares is read and write for every member by default. An admin or the member who added it can run `@Carl connection <id> members read`, or use the connection's page on the hosted dashboard. Other members can then only use tools Carl knows are reads, so on a custom MCP server that can mean no tools. Admins and that member can still write, with the usual approvals. `@Carl connection <id> members write` changes it back. See [ADR 0058](../../docs/adr/0058-access-levels-and-who-may-use-carl.md).

Use `@Carl connections` to see IDs and status. Admins can use `@Carl disable <id>` and `@Carl enable <id>`. An admin or the owner of a private connection can use `@Carl disconnect <id>`. If authorization expires, a workspace admin or private connection owner can run `@Carl reconnect <id>`. For custom servers, an admin can use `@Carl connection <id> allow <tool>` after verifying that the tool is read-only, or `@Carl connection <id> deny <tool>` to turn it off. Use `@Carl connection <id> ask <tool>` to clear an override and restore the tool's default policy.

Slack admins can choose **Always allow** on eligible approval cards. Grants mainly apply in DMs and scheduled runs. Carl still asks after reading outside content, including earlier channel messages fetched for a new mention or a recalled fact. Use the `ask` command above to undo the grant.

Full workspace members can ask `@Carl what are my open Linear issues this week?`, `@Carl what's in the Jira release?` or `@Carl use tavily to find recent reports`. For a custom connection, say `use <name>`, as in `@Carl use reports to find the latest summary`. Carl sends answers that use private connections by DM.

### Connect a REST API

For a service without an MCP server, an admin can connect its HTTP API: `@Carl connect api https://api.example.com/v1 as billing`. Add `private` to keep it to yourself. On hosted Carl you can also use **Add any REST API** on the dashboard's Connections page. Include any version prefix in the base URL, because Carl never sends a request outside it.

The setup link opens a form for the credential: a bearer token, an API key in a header or query parameter, or a username and password. Enter it only there, never in Slack. You can also add the API's OpenAPI 3 document as a URL or a file, up to 4 MiB of JSON or 1 MiB of YAML. Carl then offers up to 500 of its operations as tools. Without one, Carl writes the requests itself.

Carl runs GET requests without asking unless the path or arguments look like a change. If the API's GET requests can change data, choose that in the form and Carl asks each time. Admins can allow a POST, PUT or PATCH operation with `@Carl connection <id> allow <tool>`. DELETE requests, and any change on an API without an OpenAPI document, always ask.

Say `use <name>` to use the API, as in `@Carl use billing to list unpaid invoices`. Carl doesn't test the credential at setup. If the API refuses it later, use `@Carl reconnect <id>`, where you can also upload a newer document. See [ADR 0050](../../docs/adr/0050-rest-api-connections.md) for the limits.

### Use your connections

Ask for a table, as in `@Carl use tavily to compare three CI tools and give me a table`, and Carl answers with its sources and attaches a CSV to the thread (or to the DM for a private answer). Carl builds the file from structured rows, quotes cells per RFC 4180 and prefixes cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return so spreadsheets don't run them as formulas. A file holds at most 1,000 rows and 1 MiB. Uploads need the `files:write` bot scope. Workspaces that installed Carl before it was added keep the text answer and get a note asking an admin to reinstall Carl. For a self-hosted app, add `files:write` under **OAuth & Permissions** and reinstall it to the workspace.

## Jobs

A job is a goal Carl works on over several days. Ask for one in your own words: the goal, how to tell that it is done, and if you like an end date and the most it may spend. Carl posts a draft with a plan, a check-in rhythm, an end date and a spending cap. Reply `confirm` in that thread to start it. Nothing runs before that.

Each check-in does the next part of the plan, posts a short report in the thread and saves the plan and notes for the next one. It is charged to you like any other request and asks for the same approvals. A job's approval request stays open for 7 days. If Carl asks you a question, reply in the job's thread; you don't need to mention him. Your next message there counts as the answer, unless it is a command.

| Command                         | What it does                                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| `jobs`                          | Lists the jobs you can see                                                                |
| `job <id>`                      | Shows the plan, notes, cost and any open question, in the job's channel or its owner's DM |
| `job pause\|resume\|end <id>`   | Controls a job. For its owner and workspace admins                                        |
| `job <id> cap $20`              | Changes the spending cap. The owner only, like the commands below                         |
| `job <id> until <date>`         | Changes the end date                                                                      |
| `job <id> goal: <new goal>`     | Changes the goal                                                                          |
| `job <id> rhythm: <new rhythm>` | Changes how often Carl checks in, at most once an hour                                    |

A job ends when its goal is met or its end date passes. Carl pauses it when it reaches its cap or after 5 check-ins without progress. He always says why. If your workspace uses its own AI key, Carl can't count model costs toward the cap, and the draft says so. You can have 3 open jobs, and a workspace 10. See [ADR 0056](../../docs/adr/0056-helpers-and-jobs.md).

## Helpers

For a request that needs a lot of reading in connected services, Carl can split the work between up to three helpers at the same time, and six for one request. A helper can only read. Its cost is part of the same receipt and the same limits, and Stop ends all of them. Requests from the public API can't use helpers or start jobs.

## API

Hosted Carl only, for now ([ADR 0055](../../docs/adr/0055-public-api.md)). On self-hosted Carl these paths answer 404.

Create a token under **API** in the dashboard and send it as `Authorization: Bearer <token>`. A token acts as you: same connections, spend limits and receipts. Each request appears in your direct messages with Carl, and tools that may write wait there for your approval. Coding tasks and the cloud browser don't work over the API.

| Path                                          | What it does                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `POST /v1/tasks`                              | Starts a task from `{"request": "..."}`. Send an `Idempotency-Key` header to retry safely.         |
| `GET /v1/tasks/<id>?wait=25`                  | The task's `status` and `answer`. `wait` holds the reply for up to 25 seconds while the task runs. |
| `POST /v1/tasks/<id>/stop`                    | Stops the task.                                                                                    |
| `POST /v1/mcp`                                | Carl as an MCP server (Streamable HTTP, bearer token, no OAuth yet).                               |
| `GET /v1/models`, `POST /v1/chat/completions` | For OpenAI clients. The base URL ends in `/v1` and the model is `carl`.                            |

A status is `queued`, `running`, `waiting_for_approval`, `completed`, `stopped`, `limited`, `failed` or `expired`. Carl keeps a task for 24 hours after its last change.

Chat completions wait up to 5 minutes. With `stream: true` the answer arrives in one piece. Carl refuses options he can't follow, such as `temperature` or `tools`. Send an `Idempotency-Key` here too, so a network retry doesn't start a second task.

## Local development

Create a Slack app in a development workspace using step 1. From the repository root, install dependencies and copy the local secrets template.

```sh
pnpm install
cp apps/agent/.dev.vars.example apps/agent/.dev.vars
```

Fill in the Slack signing secret, bot token, and model key. Start the Worker, then start the tunnel in another terminal.

```sh
pnpm --filter @carl/agent dev
cloudflared tunnel --url http://localhost:8787
```

Open `/setup` on the tunnel's HTTPS address and follow step 3. Update the Slack URLs whenever the tunnel address changes.

## Hosted mode locally

The hosted-mode Wrangler configs in `apps/agent/wrangler.jsonc` and `apps/web/wrangler.jsonc` ship with `<your-d1-database-id>` as the D1 `database_id`. To deploy hosted mode yourself, run `npx wrangler d1 create carl` and paste the returned id there. Local development does not need it.

1. Copy `apps/agent/.dev.vars.example` to `apps/agent/.dev.vars.hosted`. Set the signing secret, model key, `CARL_FEE_BPS`, and `SLACK_TOKEN_ENCRYPTION_KEY`. Use the same encryption key in `apps/web` and leave `SLACK_BOT_TOKEN` empty.
2. Start Docker. From the repository root, run:

   ```sh
   pnpm --filter @carl/agent db:migrate:local
   pnpm --filter @carl/agent dev:hosted
   ```

3. Run the [web app](../web/README.md) on another port using the same repo-root `.wrangler/state` directory so both Workers share D1.
4. Tunnel both Workers over HTTPS. Use [slack-manifest.json](slack-manifest.json) for the hosted Slack app. Point the request URLs at the agent tunnel and both OAuth callback URLs at the web tunnel. Sign in on the web app, buy test credits, and choose **Add to Slack**.

### GitHub App setup

For hosted mode, register the app using the [web setup guide](../web/README.md#github-app-setup). Set `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, and `CARL_WEB_URL` in the hosted agent. `CARL_WEB_URL` is the web app's HTTPS origin. Convert the downloaded key before setting the secret.

```sh
openssl pkcs8 -topk8 -nocrypt -in github-app.pem -out github-app-pkcs8.pem
```

Link the installation from the dashboard before sending a coding request. Carl re-checks access before opening a pull request automatically and posts its link and test result in the Slack thread.

New self-hosted apps created through `/setup` already subscribe to **Issues** and **Pull requests**. For an existing app, edit its GitHub App settings. Under **Webhook**, turn on **Active**, set the URL to the agent Worker's public HTTPS origin followed by `/github/webhook`, and set a webhook secret. Under **Permissions & events**, subscribe to **Issues** and **Pull requests** and save. Set the same secret as `GITHUB_WEBHOOK_SECRET` on the agent Worker. Hosted deployments can use the agent's `workers.dev` URL. [GitHub App settings](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration)

To check that the webhook works, open an issue or pull request in a repository the GitHub App can access. In hosted mode, look for **Last event received** next to the installation in the dashboard's GitHub panel. In self-hosted mode, reopen Carl's Slack App Home and check **Connections**. For apps created through `/setup`, GitHub sends the first ping before the Worker has the webhook secret, so that delivery fails. After setting the secret, redeliver the ping from the GitHub App's **Advanced > Recent Deliveries** or open an issue.
