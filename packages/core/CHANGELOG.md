# @carl/core

## 0.2.0

### Minor Changes

- 01a9ab1: Slack workspace admins can choose Always allow on eligible connection approval cards. Carl still asks after reading outside content. Admins can hide the button in dashboard settings.
- 14df07d: Give the model Carl's own commands as tools, so a typo or slash-style request for a connection, schedule or memory change runs the real command instead of getting invented setup steps.
- 235eed0: Add ClickUp, monday.com, Airtable, Attio, Vercel, Amplitude and Mixpanel presets for the vendors' official remote MCP servers. All seven sign in with OAuth and need no operator setup. The web Connections page shows logos for ClickUp, Airtable, Vercel and Mixpanel.
- 6323978: Add Supabase, Neon, Miro, Todoist, Close, Pipedrive, Fireflies and Calendly presets for the vendors' official remote MCP servers. All eight sign in with OAuth and need no operator setup. Todoist, Fireflies and Calendly are private to the member who connects them, and new Granola connections now are too. The web Connections page shows logos for Supabase, Neon, Miro, Todoist and Calendly.
- 9cb1861: Add a Cloudflare MCP preset. Connect with OAuth to look up accounts, DNS records, Worker names and Cloudflare docs. Carl asks before using any other tool.
- fd97285: Add OAuth connections for GitLab, incident.io, Plain, Apollo, Klaviyo, Superhuman Docs (formerly Coda) and Hex. Apollo, Superhuman Docs and Hex are private to the member who connects them. Carl asks before running any tool outside each preset's read-only list.
- 85c9d70: Split the hosted org balance into included credits (granted each paid cycle, wiped at cycle end) and purchased credits (top-ups, never expire). Reservations spend included credits first. New ledger kinds grant and expire.
- c322b66: Create Slack schedules that run when a connected GitHub repository opens an issue or pull request, or when someone adds a specified label to an issue. Carl charges the creator for each run and asks for approval before using write tools.
- 0241825: Hosted Claude runs on Amazon Bedrock global inference profiles and Gemini on the Gemini API, both priced at list price. Hosted Carl no longer routes through OpenRouter.
- 14df07d: Link GitHub App installations to hosted organizations and open pull requests automatically for Slack coding tasks. Carl posts the PR link and test result in the thread.
- 0d124d8: Add private Make and Framer connections. Carl asks before running their tools by default. Mention make.com or Framer in requests. OAuth registration for Make and Superhuman Docs uses `client_secret_post`.
- 353a6ed: Let workspace admins use their own OAuth app for a custom MCP server. The dashboard and self-hosted App Home show the redirect URL to register and let admins enter the client ID, secret and scopes. Carl encrypts the saved credentials and removes them when the connection is deleted.
- ac0c607: Choose a model for a scheduled task in Slack or when adding a task in the dashboard. Slack also supports pinning a model for GitHub event schedules. Members can pin models with known input and output rates at or below the workspace default. Slack admins and owners can pin any available model. Schedules without a pin use the workspace default when they run.
- 277428f: Add Sentry, PostHog, Granola and Intercom presets for the vendors' official remote MCP servers.
- 8937589: Own-key flow, round 2: the web dashboard reads as own-key mode (no included-credits wording, keys and model pointed to App Home, top-ups folded away), a key saved on Carl's AI asks whether to switch to it and is listed as not in use until then, members get a short note on which AI is on and that an admin can change it, hosted Home never mentions the deployment's configuration, a workspace on its own key starts on the provider's everyday model instead of the priciest one, and own-key receipts show input and output tokens.
- 94f6d4c: Ask Carl for a PDF report with sections, tables and charts. Carl builds it in the analysis sandbox and attaches it to the Slack thread.
- 78cf449: Hosted Carl takes no new tasks without an active plan, and admins can switch a workspace to its own AI key in App Home. On own key the plan is the whole fee: model calls and coding server time cost $0 on top of the AI bill, with a daily cap on coding jobs. Workspaces installed before PLAN_LAUNCH_AT keep working on their credits for 30 days and get a weekly note to admins.
- 4421b72: Add HubSpot, Asana, Gmail, Google Calendar and Google Drive presets. They sign in with an OAuth app the operator registers with each vendor, set through `MCP_<VENDOR>_CLIENT_ID` and `MCP_<VENDOR>_CLIENT_SECRET`, and use one shared redirect URL, `/mcp/callback`. Without the variables, Slack and App Home say the preset isn't set up. Google presets are private to the member who connects them.
- 6461286: Add GitHub, Notion, Stripe and Atlassian (Jira, Confluence) presets for the vendors' official remote MCP servers, list unconnected presets in App Home, and name each key preset's key on its setup form.
- 14df07d: Keep connection tool results over 4 KiB as task working memory and show the model a preview with a handle it can page or search with `read_result`.
- 2cadb22: Set an end date for a recurring Slack schedule with `until <date>`. Carl shows the date in the preview and stops the schedule after its last eligible run.
- 14df07d: In Slack split view, a DM to Carl includes recent messages from the channel you're viewing. The Messages tab gets suggested prompts. Stop ends a reply or coding task early and charges only for what Carl used.
- b2bb6f9: Members can schedule a task to run when a new message matches a phrase in a public Slack channel Carl has joined. In runs started by a Slack message, GitHub event or webhook, connection tools an admin set to `allow` now ask before writing.
- 8616e40: After each hosted task Carl sends the requester a private receipt (model, server time, Carl's 20%, total), and App Home lists recent receipts.
- 14df07d: Find connection tools with `search_tools` over a BM25 index and call them with `call_tool`, replacing `open_connection` and its 24-tool, 8 KiB cut-off.
- 7ceef40: Add a workspace Activity log for admins. It shows approval decisions, settings changes such as webhook rotation, settled charges grouped by task and member, and credit top-ups.
- f755368: Add workspace instructions: a custom prompt of up to 4,000 characters that Carl follows for everyone in the workspace. Admins edit it in App Home or with `@Carl instructions set`, and anyone can read it with `@Carl instructions`.

### Patch Changes

- 985e173: Apollo connects again: Carl registers its own OAuth client with Apollo, whose token endpoint refused Carl's client metadata document. A failed sign-in now shows the provider's OAuth error code, such as `authorization:invalid_client`.
- 03a2b32: Slack approval cards show Gmail recipients and message content, or Google Calendar event details. The preview stays visible after the approval is decided.
- 70d9fa1: The workspace Activity log shows who changed the sign-in app for a custom connection.
- c481333: Billing fixes from the independent review: a task is charged by the mode (own key or credits) it started in, plan refunds and disputes take the cycle's credits back and end the plan, a second paid subscription is cancelled and refunded, the cycle's credits are granted once when switching back to credits, refused subscriptions never grant, free server time needs a paid plan, and receipts say when a charge is still settling.
- cc5ccb8: Carl can use tools with input schemas up to 32 KiB, such as Google Calendar's `create_event`, which the old 8 KiB limit turned off. Private answers show bold and other Markdown formatting instead of literal asterisks.
- baac2b3: Add an Activity page where Slack members can see their recent tasks, review pending approvals in Slack, and check settled charges.
- de6a484: `MCP_<VENDOR>_WORKSPACES` limits a vendor's presets to listed Slack workspaces, so Google's connectors can stay with test workspaces until Google verifies the app. Other workspaces see them as not set up ("Coming soon" on the web).
- 2b1d7d8: Fix the App Home editor for workspace instructions, which never opened: Slack refuses a text input longer than 3,000 characters, so the limit is now 3,000 in App Home and in `@Carl instructions set`.
- e9dca8e: Log the host that answered a failed model call, so an Azure endpoint can be told apart from the provider's own API.
- 14df07d: Cache the stable request prefix on Anthropic models, directly and through OpenRouter, and price Anthropic models routed through OpenRouter.
- 13ec29e: Carl opens long replies with a short answer and adds the result to the channel post when a scheduled run starts a new thread and finishes with a public summary.
