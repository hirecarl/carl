# 0037: The plan gate and the workspace's own AI key

- Status: Proposed
- Date: 2026-12-09
- Deciders: Daniel
- Amends: [0036](0036-hosted-plan.md) (the gate it left for later), [0013](0013-settings-in-app-home.md) (hosted workspaces may bring a key)

## Context
0036 exposed `planStatus` but left the agent open to workspaces with no plan. Some teams also want to pay their AI provider directly and pay Carl only for the product.

## Decision

### The plan gate
- A hosted workspace with no active plan gets no new task. Carl answers the member privately (ephemeral, never in the shared thread) with one short line and the dashboard link to start the plan. `past_due` counts as active while Stripe retries the card.
- The check runs twice: `admit` before a task starts, and again when each model or sandbox hold is reserved, so a plan that ends mid-task stops further spend. Both read the same `planStatus`.
- Credits bought as top-ups are kept when a plan ends and work again when it restarts.

### Grace for earlier installs
- `PLAN_LAUNCH_AT` (epoch milliseconds, config; unset means no grace) marks the plan launch. A workspace with no plan (never subscribed) that was installed before it keeps working on its existing credits for 30 days after `PLAN_LAUNCH_AT`, so the deploy cuts nobody off. A cancelled or unpaid plan gets no grace, and neither does a workspace installed after the launch or a reinstall (the install time resets).
- During the window Carl sends admins (the installer and Slack admins) one short DM a week with the end date and the dashboard link. It is claimed once per ISO week and sent when a task is admitted, so an idle workspace is not nagged.
- After the window the normal gate applies.

### Own key
- Admins choose in App Home between "Carl's AI (credits)" and "Your own key". The choice is one row per org in `org_ai_settings` (`own_key`), read by `HostedAccess`.
- Own-key mode takes an Anthropic, OpenAI or OpenRouter key, sealed with the same `McpCrypto` envelope as self-host keys. Switching to own key with no saved key is refused with a short notice; a task on own key with no key tells the member privately.
- On own key: model calls reserve and settle $0 (a zero hold), the 20% is not charged, sandbox time is free, and `invoice.paid` still renews the cycle but grants $0 instead of $39, so the plan is the whole fee. Leftover included credits still expire on renewal. Switching mid-cycle keeps the current cycle's included credits until the cycle ends. Channel learning also runs on the workspace's own key (a zero hold, billed to nobody); with no key saved it waits.
- Free sandbox time is capped per workspace per UTC day by `BYOK_SANDBOX_DAILY_CAP` (default 50 jobs), and paid tools (web search and the like) by `BYOK_TOOL_DAILY_CAP` (default 100 calls), both counted atomically with the hold. Hitting either tells the member privately. Neither is free unless the plan is paid.
- App Home explains this in plain words on the same screen: no monthly credits on own key, the plan is the whole fee, Carl adds $0 on top of the AI bill, coding server time is included, bought credits stay in the balance.

### Signing in with OpenRouter

On the hosted dashboard, workspace admins can sign in to OpenRouter from Model and keys. The dashboard stores the PKCE verifier in D1 and ties it to the admin's session and workspace. The verifier expires after 10 minutes and can be used once. The dashboard checks the callback nonce and confirms the admin still has access before exchanging the code. The resulting key goes through the same provider check, sealed storage, and audit trail as a pasted key.

### Who pays is fixed when a task starts
- The agent decides own key or credits once, when it wires a task (the same moment it picks the AI provider), and sends that choice with every reserve of the task. Flipping the switch mid-task therefore cannot make Carl pay for a customer's calls or bill a customer for their own key.
- Coding server time is free on own key only while the plan is paid (Stripe status `active` or `trialing`). In grace or while a payment is being retried it is paid from credits like model calls. The daily cap is checked and written in the same serialized step as the hold, so parallel jobs cannot pass it.

### Credits once per paid cycle
- A cycle that renewed on own key granted nothing. Switching to credits in that cycle grants its $39 once, keyed by subscription and period end (`grant:cycle:...`, tracked in `subscriptions.credited_period_end`), so flipping back and forth never grants twice. It grants only when that period's own invoice is already in (`subscriptions.paid_period_end`): Stripe moves the period about an hour before it, and the invoice grants then. A period is granted once across both paths.

## Consequences
- Going live needs the plan Price to exist first, because the gate blocks orgs without a plan, and `MCP_TOKEN_ENCRYPTION_KEY` must be set on the hosted agent.
- Migration `0010_hosted_own_key` adds `org_ai_settings`.

## Alternatives considered
- Charging a smaller plan on own key: a second price and a second plan state for little gain.
- Uncapped free sandbox: server time is our only cost on own key, so it needs a ceiling.
