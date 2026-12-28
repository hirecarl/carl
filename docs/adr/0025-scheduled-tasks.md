# 0025: Scheduled tasks from Slack

- Status: Proposed
- Date: 2026-12-05
- Deciders: Maintainers
- Builds on: [0004](0004-agent-architecture.md), [0012](0012-approvals-and-security.md), [0018](0018-paid-before-use.md), [0023](0023-coding-pilot-tool-loop-and-github.md)

## Context

A member can ask Carl to run a prompt once or on a weekly pattern. The member needs to see what Carl will run, where it will post, and what a run may cost before any timer is armed. A recurring task needs to keep the same local time when the creator's time zone changes its UTC offset.

## Decision

### Approval and destination

Carl parses reminders and recurring requests without a model call. A message starting with `every` enters the schedule flow only if it names a supported day pattern. A comma or period can follow the time. The preview shows the exact prompt, destination, next run, recurrence, and a model cost estimate from the price table. It renders the creator's mention in a reminder and escapes Slack control characters in the rest of the prompt. Carl uses UTC and says so in the preview if it cannot look up the creator's Slack profile or the profile lacks a valid IANA zone. Coding requests also reserve sandbox time when coding is enabled.

Carl posts the preview in the command's thread. Only the creator can save or cancel the draft with a text reply in that thread. Drafts expire after 30 minutes. The Slack interactivity endpoint is a stub, and the existing engaged-thread handling already delivers text replies. With no draft, plain thread replies of `confirm` or `cancel` go through the normal task flow. Carl explains that there is no draft when asked in a DM or an explicit mention.

A schedule created in a reply posts into that thread. A top-level request creates a new top-level message for each run and posts the result in its replies. Mention `@carl` to start a follow-up in that new thread because its ThreadAgent has yet to engage. `schedules` shows non-deleted schedules with a short prompt excerpt. Members see schedules they created and schedules that post to the current channel. Slack workspace admins and owners can see all schedules. They can also pause, resume, delete, or run any schedule. Other members can manage their own schedules. If the profile lookup fails, Carl uses regular member permissions.

### Storage and timers

The WorkspaceAgent stores schedules, drafts, and run state in SQLite. Hosted records carry the org ID from approval. The runner verifies that the workspace still belongs to that org before posting or charging. A schedule holds an approved prompt, destination, creator, time zone, rule, and a list of MCP connection IDs.

Each occurrence uses one Agents SDK timer at a computed UTC instant. Carl converts from local wall time with `Intl.DateTimeFormat`. When clocks skip an hour, the occurrence moves forward by the size of the gap. For example, New York's 02:30 becomes 03:30 during the spring transition. When clocks repeat an hour, Carl uses its first occurrence. Resume computes the next instant from now.

The SDK callback carries the schedule ID and UTC occurrence time. The key `schedule:<id>:<occurrenceMs>` identifies the run in SQLite, the queue job, the task ID, and the ledger's task ID. Timer occurrences fall on whole seconds. A manual run uses the start of the current UTC minute plus one millisecond, so it has a distinct key even when the timer fires in the same minute. Two manual requests for the same schedule within a minute share a key. Retries reuse that key, and manual runs leave the timer in place. The callback checks the saved timer and occurrence, creates the run row, and sends the job. It computes the next occurrence from the one that just fired. A one-off becomes done when its timer fires.

### End date (2026-12-17)

A recurring request can put `until <date>` after the time and before the prompt separator. A date without a year uses the next matching day in the creator's time zone. The date must be within two years and include at least the first occurrence. The preview, schedule list, and run history show the end date in the creator's time zone.

SQLite stores the end as an exclusive UTC instant at the start of the following local day. After the last eligible occurrence, the schedule becomes done and Carl arms no timer. Its webhook stops accepting runs. The creator or a workspace admin or owner can set the date with `schedule <id> until <date>` or clear it with `schedule <id> no end date`. Edits leave paused schedules paused and can re-arm a finished schedule. Resume requires a future occurrence within the end date.

### MCP connections

Carl uses the same connection names as live mentions. Name a preset such as `linear` or say `use <name>` for a custom connection. The preview lists the connections. Any private connection requires creating the schedule in the creator's DM with Carl, where the results also post. See [multiple MCP connections](#2026-12-28-multiple-mcp-connections) for access checks and storage.

### Model choice

Put `with <id>` after the time or trigger, before the task text. For a recurring schedule with an end date, put `with <id>` before or after `until <date>`. The deterministic parser matches only IDs available to the workspace under its current billing mode and keys. It accepts `provider:id` to resolve a collision. An unmatched shorthand stays in the prompt. Use `with model=<id>` to request validation even if the ID is unavailable. Slack's preview names the model and estimates its cost from the price table when rates are available.

Slack workspace admins and owners can pin any model the workspace offers. Members can pin a model if its uncached input and output token rates are each at or below the workspace default's rates at every context length. If either price is unknown, only an admin or owner can pin the model. The dashboard shows the choices the signed-in member can pin. Carl checks the current Slack role and workspace default when saving a draft, confirming it, or creating a task in the dashboard. Only the draft's author can confirm it.

Carl saves the provider and ID with the schedule. A schedule without a saved model, including one created before this option existed, uses the workspace default at fire time. An explicit choice also applies to test runs and GitHub events. A saved schedule keeps using its pinned model if the workspace later switches to a cheaper default. Spend limits still apply to the pinned model. The ledger records the model used, and receipts show it.

Carl checks the pinned model again at confirmation and refuses to save the draft if the model is unavailable. Carl also checks after claiming a run and when continuing a run after an approval. If the check fails, Carl skips the model call and credit reservation, DMs the creator, and marks the run failed. If the schedule is active, Carl pauses it and cancels its timer. The creator can resume the schedule after access returns.

### Delivery and billing

2026-12-22: After a successful run that starts a new thread, Carl adds the answer’s opening paragraph to the channel post when there is usable public text. One-off reminders and runs that resume after approval keep their original posts. An edit failure leaves the run complete.

The timer callback and queue send each get up to three attempts. If sending still fails, Carl logs the occurrence ID and leaves the run `queued` with zero attempts. The callback advances the timer and reports the send failure to the SDK. When the callback retries, the saved timer determines whether it can still retry the transition. The hourly cleanup resends queued runs with zero attempts that are between five minutes and 24 hours old. This covers active schedules and schedules that have finished firing, including one-offs. Paused and deleted schedules are excluded. A run can be enqueued twice if its first delivery has yet to claim it.

Queue deliveries move a queued run to `running`. A setup error before a Slack post or runner call puts the run back in `queued` for a retry. Once Carl calls Slack to post an anchor or invokes the runner, an error ends the run as `failed` and the queue acknowledges it. A case where Slack posted the anchor and the response was lost is treated the same way. Failed, completed, and limited runs are terminal. Deliveries for paused or deleted schedules are skipped.

Each run has at most three claims, matching the queue's initial delivery and two retries. A redelivery can take over a `running` claim after 15 minutes if the previous attempt never recorded an outcome. SQLite preserves claims and recorded anchor timestamps across restarts. The hourly cleanup removes run rows after 30 days.

The existing runners reserve and settle charges against the creator, even when an admin runs the schedule. A spend limit or insufficient balance pauses the schedule and cancels its timer. This applies to MCP-backed runs too: the MCP task returns the limit to the runner instead of posting it. If setup finds that Slack is no longer installed for the workspace, Carl marks the run failed and pauses the schedule without posting.

## Consequences

A duplicate delivery skips a terminal run. Slack posts, billing, and the run-state update are separate operations. If a worker crashes before it records the outcome, a redelivery after the claim expires can post or charge again. A crash before the anchor timestamp is recorded can also leave a duplicate anchor.

If the queue remains unavailable through the 24-hour recovery window, that occurrence can be missed. Future recurring occurrences still have a timer.

## Alternatives considered

- UTC cron would shift the local hour across daylight saving changes.
- Model-based parsing would add cost and could interpret the same request differently on a retry.

## Sources

- [Slack `users.info`](https://docs.slack.dev/reference/methods/users.info/)
- [Slack user object](https://docs.slack.dev/reference/objects/user-object/)

## 2026-12-21: Schedule handover and deactivated owners

The schedule owner or a workspace admin can offer a handover. Carl sends the
recipient a Slack DM with the full prompt, destination, timing, model, connection,
and estimated model cost. An offer expires after seven days. The owner or an
admin can cancel it or replace it with a new offer.

Carl checks access before sending the prompt and again when the recipient
accepts. The recipient must be an active full workspace member with access to
the destination and each connection. Carl applies the existing model price rule as
the recipient. It refuses handover for private connections, personal DMs, and
channels where the existing Slack token cannot verify access.
Carl cannot verify access to private Slack channels with its current scopes.
Edits to the agreed schedule details invalidate the offer. Runs can update notes
and the next run time while an offer remains open. Pausing and resuming also
preserve the offer. Finished and deleted schedules cannot be accepted.

Acceptance changes the owner and revokes the existing webhook URL in one SQLite
transaction. The new owner can request a fresh URL. A paused schedule stays
paused. Queued runs, active runs, and pending approvals keep their original
owner and billing. Carl records handover offers and decisions in the audit trail.

At run time, Carl checks the run owner's Slack profile before posting or
spending. A confirmed deactivation fails the run and pauses an active schedule
if that member still owns it. Finished schedules stay done. Carl cancels the
timer when it pauses the schedule and DMs up to five workspace admins, excluding
the deactivated owner. The DM suggests recreating or deleting the schedule if
it finished or cannot be handed over. If Slack cannot confirm deactivation, the
run proceeds as usual.

## 2026-12-28: Multiple MCP connections

A schedule can use up to four connections. Slack resolves names from the task text, and the dashboard uses the selected connections. Carl checks that each connection belongs to the workspace's org, is active, and is usable by the creator before saving. A run can use only the saved connections.

Carl repeats the check before running a test, before a queued run posts or reserves credits, and before continuing a run after approval. If a queued run or approval continuation loses access to any connection, Carl skips the model call and credit reservation, fails the run, and DMs its creator. Carl pauses the schedule and cancels its timer if the run's creator still owns it. A schedule that reached its end date stays done. A test with an unavailable connection is skipped and recorded as failed. GitHub, Slack message, and webhook runs still require approval for writes.

SQLite stores the list in a nullable `connection_ids` column. Rows with a null list read their old `connection_id` as a list of zero or one item. Pending drafts with the old JSON field use the same fallback. A new schedule with exactly one connection also writes `connection_id`, so a rollback keeps it.

A leading `use ...:` clause lists connections only when at least one item names a preset or a connection the creator can see; otherwise it is part of the prompt. Carl then refuses a list with an item it can't find, and adds connections mentioned elsewhere in the prompt. The `at` before a time can be left out only when a colon or `use` follows the time.

## 2026-12-28: Schedule followers

Full Slack workspace members can follow a schedule if Carl can verify access to
its destination channel. Carl refuses schedules that post to DMs or use private
connections. A workspace member can read a public channel in that workspace.
For private channels, Carl would need to confirm channel membership. Its current
Slack scopes cannot do that.

A schedule stores up to 20 followers in its workspace and org. Deletion removes
the subscriptions. Carl rechecks followers one at a time before delivery and
after notifying the new owner of a handover. A check that denies access removes
the follower. If the check fails with an error, Carl skips delivery for that
follower for the run and keeps the subscription. Following grants no management
rights and leaves billing with the run's owner.

Carl sends the public reply after it posts to the destination channel, including
all streamed text from a successful run. A run waiting on approval sends its
reply to followers after it resumes and posts the answer. Carl claims delivery
in SQLite before calling Slack. A lost response or a crash after the claim can
leave a follower without a DM for that run. Delivery never retries the run or
charges the owner again. Carl stores no copy of the answer for follower delivery.
