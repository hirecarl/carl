# @carl/billing

## 0.2.0

### Minor Changes

- 14df07d: Add Slack sign-in, Stripe credit purchases, workspace installs and usage history to the hosted control plane.
- 85c9d70: Split the hosted org balance into included credits (granted each paid cycle, wiped at cycle end) and purchased credits (top-ups, never expire). Reservations spend included credits first. New ledger kinds grant and expire.
- baac2b3: Add an Activity page where Slack members can see their recent tasks, review pending approvals in Slack, and check settled charges.
- de05a2f: Add optional auto top-up for hosted credits: the card saved at Checkout is charged off-session when the balance falls below a threshold, within a monthly limit, with settings in the web dashboard and Slack App Home.
- 6839b14: Add the hosted plan: a $39 monthly Stripe subscription per workspace, with verified invoice and subscription webhooks, a subscriptions table, included credits granted each paid cycle, the UAE block on the subscription Checkout, a $10 minimum top-up, and the plan and credit buckets on the dashboard.
- 8937589: Own-key flow, round 2: the web dashboard reads as own-key mode (no included-credits wording, keys and model pointed to App Home, top-ups folded away), a key saved on Carl's AI asks whether to switch to it and is listed as not in use until then, members get a short note on which AI is on and that an admin can change it, hosted Home never mentions the deployment's configuration, a workspace on its own key starts on the provider's everyday model instead of the priciest one, and own-key receipts show input and output tokens.
- 78cf449: Hosted Carl takes no new tasks without an active plan, and admins can switch a workspace to its own AI key in App Home. On own key the plan is the whole fee: model calls and coding server time cost $0 on top of the AI bill, with a daily cap on coding jobs. Workspaces installed before PLAN_LAUNCH_AT keep working on their credits for 30 days and get a weekly note to admins.
- d9a3591: Download a month of charges, top-ups and credits as a CSV from the Usage page.
- f1d0f11: Manage hosted Carl's connections, scheduled tasks, memory, model keys, instructions, and spend limits from the web dashboard. Billing has its own page, and Usage shows daily Carl charges for the last 30 UTC dates.
- 7ceef40: Add a workspace Activity log for admins. It shows approval decisions, settings changes such as webhook rotation, settled charges grouped by task and member, and credit top-ups.

### Patch Changes

- c481333: Billing fixes from the independent review: a task is charged by the mode (own key or credits) it started in, plan refunds and disputes take the cycle's credits back and end the plan, a second paid subscription is cancelled and refunded, the cycle's credits are granted once when switching back to credits, refused subscriptions never grant, free server time needs a paid plan, and receipts say when a charge is still settling.
- 901852e: Let buyers add any whole-dollar amount from $5 to $500, put auto top-up inside the balance card, and save a card for auto top-up only when an owner or admin pays.
- dd78e42: Name hirecarl.com on credit charges, make auto top-up claims atomic and stop replays after it is turned off, keep workers.dev on for hosted deploys, and default hosted Carl to Gemini.
- 14df07d: Run Carl in hosted mode with per-workspace Slack tokens and prepaid credits. Free model calls require a positive balance and settle at zero cost.
- 0581eec: The own-key switch is per workspace: one workspace's admins no longer switch every workspace of the org, and the plan's included credits are only withheld once every workspace runs on its own key. The plan portal no longer creates a Stripe customer for an org that never had a plan, and the dashboard hides "Start the plan" while a paid Checkout waits for Stripe's webhook.
- 6003371: Scope Activity charges and task receipts to the selected Slack workspace. Keep recent task history for each installation under its own row limit.
- 34701a9: Replace a saved Stripe customer that Stripe no longer has, so checkout keeps working after a Stripe account change, and log Stripe failures with their type, code and request ID.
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
  - @carl/metering@0.2.0
