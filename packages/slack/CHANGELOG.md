# @carl/slack

## 0.2.0

### Minor Changes

- 01a9ab1: Slack workspace admins can choose Always allow on eligible connection approval cards. Carl still asks after reading outside content. Admins can hide the button in dashboard settings.
- 0e4508f: App Home own-key flow: the keys sit under the own-key switch, picking your own key with none saved opens the add-key step and switches once the key is saved, saved keys can be removed, Google Gemini keys are accepted, every key is checked with a free provider call before it is saved, and the model picker shows readable names grouped by the key that runs them, with prices per million tokens on Carl's AI.
- ab82fad: Choose learning channels and set member limits by name on the web dashboard, instead of by Slack ID.
- de05a2f: Add optional auto top-up for hosted credits: the card saved at Checkout is charged off-session when the balance falls below a threshold, within a monthly limit, with settings in the web dashboard and Slack App Home.
- 14df07d: Link GitHub App installations to hosted organizations and open pull requests automatically for Slack coding tasks. Carl posts the PR link and test result in the thread.
- 353a6ed: Let workspace admins use their own OAuth app for a custom MCP server. The dashboard and self-hosted App Home show the redirect URL to register and let admins enter the client ID, secret and scopes. Carl encrypts the saved credentials and removes them when the connection is deleted.
- 8937589: Own-key flow, round 2: the web dashboard reads as own-key mode (no included-credits wording, keys and model pointed to App Home, top-ups folded away), a key saved on Carl's AI asks whether to switch to it and is listed as not in use until then, members get a short note on which AI is on and that an admin can change it, hosted Home never mentions the deployment's configuration, a workspace on its own key starts on the provider's everyday model instead of the priciest one, and own-key receipts show input and output tokens.
- 78cf449: Hosted Carl takes no new tasks without an active plan, and admins can switch a workspace to its own AI key in App Home. On own key the plan is the whole fee: model calls and coding server time cost $0 on top of the AI bill, with a daily cap on coding jobs. Workspaces installed before PLAN_LAUNCH_AT keep working on their credits for 30 days and get a weekly note to admins.
- 4421b72: Add HubSpot, Asana, Gmail, Google Calendar and Google Drive presets. They sign in with an OAuth app the operator registers with each vendor, set through `MCP_<VENDOR>_CLIENT_ID` and `MCP_<VENDOR>_CLIENT_SECRET`, and use one shared redirect URL, `/mcp/callback`. Without the variables, Slack and App Home say the preset isn't set up. Google presets are private to the member who connects them.
- 6461286: Add GitHub, Notion, Stripe and Atlassian (Jira, Confluence) presets for the vendors' official remote MCP servers, list unconnected presets in App Home, and name each key preset's key on its setup form.
- 4c2652a: Add scheduled tasks on the web dashboard, from a gallery of ready-made ones or in your own words.
- 14df07d: In Slack split view, a DM to Carl includes recent messages from the channel you're viewing. The Messages tab gets suggested prompts. Stop ends a reply or coding task early and charges only for what Carl used.
- 14df07d: Keep the original question in long Slack threads, read recent channel messages for new mentions, and follow Slack message links from the same channel. Save, list, edit, or delete facts Carl can recall in that conversation.
- b2bb6f9: Members can schedule a task to run when a new message matches a phrase in a public Slack channel Carl has joined. In runs started by a Slack message, GitHub event or webhook, connection tools an admin set to `allow` now ask before writing.
- 14df07d: Carl learns short facts from public Slack channels, cites the original messages, and suggests tasks he can do for the team. Use `knowledge` and `forget` to manage learned facts, and `ideas off` to mute suggestions. Reinstall the Slack app to grant channel discovery and joining permissions.
- 8616e40: After each hosted task Carl sends the requester a private receipt (model, server time, Carl's 20%, total), and App Home lists recent receipts.
- ec6abdd: Connect tools from the web app: a Connections page on the hosted dashboard lists the services Carl can connect, with Connect, Reconnect and Disconnect buttons that follow the same admin rules as `@Carl connect` in Slack. After sign-in, the browser returns to the page and Carl sends the summary by DM. App Home links to the page.
- f755368: Add workspace instructions: a custom prompt of up to 4,000 characters that Carl follows for everyone in the workspace. Admins edit it in App Home or with `@Carl instructions set`, and anyone can read it with `@Carl instructions`.

### Patch Changes

- 03a2b32: Slack approval cards show Gmail recipients and message content, or Google Calendar event details. The preview stays visible after the approval is decided.
- c481333: Billing fixes from the independent review: a task is charged by the mode (own key or credits) it started in, plan refunds and disputes take the cycle's credits back and end the plan, a second paid subscription is cancelled and refunded, the cycle's credits are granted once when switching back to credits, refused subscriptions never grant, free server time needs a paid plan, and receipts say when a charge is still settling.
- cc5ccb8: Carl can use tools with input schemas up to 32 KiB, such as Google Calendar's `create_event`, which the old 8 KiB limit turned off. Private answers show bold and other Markdown formatting instead of literal asterisks.
- c1df64f: Show the last GitHub webhook event in the hosted dashboard and in self-hosted Slack App Home. Self-hosted App Home also shows when GitHub verified the webhook with a ping.
- 2b1d7d8: Fix the App Home editor for workspace instructions, which never opened: Slack refuses a text input longer than 3,000 characters, so the limit is now 3,000 in App Home and in `@Carl instructions set`.
- 94f6d4c: Ask Carl for a PDF report with sections, tables and charts. Carl builds it in the analysis sandbox and attaches it to the Slack thread.
- 5adc879: Personal presets (Gmail, Google Calendar, Google Drive) work per person: any full member of the Slack workspace connects their own, in Slack or on the web, and each member's connection is theirs alone. Admins can see that one exists and disconnect it, but never use it. Workspace-wide and custom connections stay admin-only. Existing workspaces move to per-owner connection names on first start, keeping every connection.
- 4f7a5f8: Approval messages describe the action in plain words, with the exact arguments folded below.
- e0ea39b: Carl stops waiting for a Slack request after 30 seconds, so a request that Slack never answers can no longer hold up a reply.
- 13ec29e: Carl opens long replies with a short answer and adds the result to the channel post when a scheduled run starts a new thread and finishes with a public summary.
- f1d0f11: Manage hosted Carl's connections, scheduled tasks, memory, model keys, instructions, and spend limits from the web dashboard. Billing has its own page, and Usage shows daily Carl charges for the last 30 UTC dates.
- Updated dependencies [01a9ab1]
- Updated dependencies [985e173]
- Updated dependencies [03a2b32]
- Updated dependencies [70d9fa1]
- Updated dependencies [c481333]
- Updated dependencies [cc5ccb8]
- Updated dependencies [14df07d]
- Updated dependencies [14df07d]
- Updated dependencies [235eed0]
- Updated dependencies [6323978]
- Updated dependencies [9cb1861]
- Updated dependencies [fd97285]
- Updated dependencies [85c9d70]
- Updated dependencies [901852e]
- Updated dependencies [baac2b3]
- Updated dependencies [c1df64f]
- Updated dependencies [c322b66]
- Updated dependencies [de6a484]
- Updated dependencies [de05a2f]
- Updated dependencies [0241825]
- Updated dependencies [14df07d]
- Updated dependencies [6839b14]
- Updated dependencies [2b1d7d8]
- Updated dependencies [e9dca8e]
- Updated dependencies [0d124d8]
- Updated dependencies [353a6ed]
- Updated dependencies [ac0c607]
- Updated dependencies [277428f]
- Updated dependencies [0581eec]
- Updated dependencies [8937589]
- Updated dependencies [94f6d4c]
- Updated dependencies [78cf449]
- Updated dependencies [4421b72]
- Updated dependencies [6461286]
- Updated dependencies [14df07d]
- Updated dependencies [14df07d]
- Updated dependencies [2cadb22]
- Updated dependencies [14df07d]
- Updated dependencies [b2bb6f9]
- Updated dependencies [13ec29e]
- Updated dependencies [8616e40]
- Updated dependencies [14df07d]
- Updated dependencies [7ceef40]
- Updated dependencies [f755368]
  - @carl/core@0.2.0
  - @carl/config@0.2.0
  - @carl/db@0.2.0
