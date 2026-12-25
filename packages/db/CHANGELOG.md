# @carl/db

## 0.2.0

### Minor Changes

- 85c9d70: Split the hosted org balance into included credits (granted each paid cycle, wiped at cycle end) and purchased credits (top-ups, never expire). Reservations spend included credits first. New ledger kinds grant and expire.
- de05a2f: Add optional auto top-up for hosted credits: the card saved at Checkout is charged off-session when the balance falls below a threshold, within a monthly limit, with settings in the web dashboard and Slack App Home.
- 14df07d: Link GitHub App installations to hosted organizations and open pull requests automatically for Slack coding tasks. Carl posts the PR link and test result in the thread.
- 6839b14: Add the hosted plan: a $39 monthly Stripe subscription per workspace, with verified invoice and subscription webhooks, a subscriptions table, included credits granted each paid cycle, the UAE block on the subscription Checkout, a $10 minimum top-up, and the plan and credit buckets on the dashboard.
- 8937589: Own-key flow, round 2: the web dashboard reads as own-key mode (no included-credits wording, keys and model pointed to App Home, top-ups folded away), a key saved on Carl's AI asks whether to switch to it and is listed as not in use until then, members get a short note on which AI is on and that an admin can change it, hosted Home never mentions the deployment's configuration, a workspace on its own key starts on the provider's everyday model instead of the priciest one, and own-key receipts show input and output tokens.
- 78cf449: Hosted Carl takes no new tasks without an active plan, and admins can switch a workspace to its own AI key in App Home. On own key the plan is the whole fee: model calls and coding server time cost $0 on top of the AI bill, with a daily cap on coding jobs. Workspaces installed before PLAN_LAUNCH_AT keep working on their credits for 30 days and get a weekly note to admins.

### Patch Changes

- c481333: Billing fixes from the independent review: a task is charged by the mode (own key or credits) it started in, plan refunds and disputes take the cycle's credits back and end the plan, a second paid subscription is cancelled and refunded, the cycle's credits are granted once when switching back to credits, refused subscriptions never grant, free server time needs a paid plan, and receipts say when a charge is still settling.
- c1df64f: Show the last GitHub webhook event in the hosted dashboard and in self-hosted Slack App Home. Self-hosted App Home also shows when GitHub verified the webhook with a ping.
- 0581eec: The own-key switch is per workspace: one workspace's admins no longer switch every workspace of the org, and the plan's included credits are only withheld once every workspace runs on its own key. The plan portal no longer creates a Stripe customer for an org that never had a plan, and the dashboard hides "Start the plan" while a paid Checkout waits for Stripe's webhook.
