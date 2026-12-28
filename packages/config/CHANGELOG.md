# @carl/config

## 0.2.0

### Minor Changes

- 14df07d: Add Slack sign-in, Stripe credit purchases, workspace installs and usage history to the hosted control plane.
- c322b66: Create Slack schedules that run when a connected GitHub repository opens an issue or pull request, or when someone adds a specified label to an issue. Carl charges the creator for each run and asks for approval before using write tools.
- 0241825: Hosted Claude runs on Amazon Bedrock global inference profiles and Gemini on the Gemini API, both priced at list price. Hosted Carl no longer routes through OpenRouter.
- 14df07d: Link GitHub App installations to hosted organizations and open pull requests automatically for Slack coding tasks. Carl posts the PR link and test result in the thread.
- 6839b14: Add the hosted plan: a $39 monthly Stripe subscription per workspace, with verified invoice and subscription webhooks, a subscriptions table, included credits granted each paid cycle, the UAE block on the subscription Checkout, a $10 minimum top-up, and the plan and credit buckets on the dashboard.
- 78cf449: Hosted Carl takes no new tasks without an active plan, and admins can switch a workspace to its own AI key in App Home. On own key the plan is the whole fee: model calls and coding server time cost $0 on top of the AI bill, with a daily cap on coding jobs. Workspaces installed before PLAN_LAUNCH_AT keep working on their credits for 30 days and get a weekly note to admins.
- 4421b72: Add HubSpot, Asana, Gmail, Google Calendar and Google Drive presets. They sign in with an OAuth app the operator registers with each vendor, set through `MCP_<VENDOR>_CLIENT_ID` and `MCP_<VENDOR>_CLIENT_SECRET`, and use one shared redirect URL, `/mcp/callback`. Without the variables, Slack and App Home say the preset isn't set up. Google presets are private to the member who connects them.

### Patch Changes

- c481333: Billing fixes from the independent review: a task is charged by the mode (own key or credits) it started in, plan refunds and disputes take the cycle's credits back and end the plan, a second paid subscription is cancelled and refunded, the cycle's credits are granted once when switching back to credits, refused subscriptions never grant, free server time needs a paid plan, and receipts say when a charge is still settling.
- 901852e: Let buyers add any whole-dollar amount from $5 to $500, put auto top-up inside the balance card, and save a card for auto top-up only when an owner or admin pays.
- de6a484: `MCP_<VENDOR>_WORKSPACES` limits a vendor's presets to listed Slack workspaces, so Google's connectors can stay with test workspaces until Google verifies the app. Other workspaces see them as not set up ("Coming soon" on the web).
- Updated dependencies [01a9ab1]
- Updated dependencies [985e173]
- Updated dependencies [03a2b32]
- Updated dependencies [70d9fa1]
- Updated dependencies [c481333]
- Updated dependencies [cc5ccb8]
- Updated dependencies [14df07d]
- Updated dependencies [235eed0]
- Updated dependencies [6323978]
- Updated dependencies [9cb1861]
- Updated dependencies [fd97285]
- Updated dependencies [85c9d70]
- Updated dependencies [baac2b3]
- Updated dependencies [c322b66]
- Updated dependencies [de6a484]
- Updated dependencies [0241825]
- Updated dependencies [14df07d]
- Updated dependencies [2b1d7d8]
- Updated dependencies [e9dca8e]
- Updated dependencies [0d124d8]
- Updated dependencies [353a6ed]
- Updated dependencies [ac0c607]
- Updated dependencies [277428f]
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
  - @carl/metering@0.2.0
