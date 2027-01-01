# 0060: Let admins delete a workspace's data

- Status: Proposed
- Date: 2027-01-01

## Context

Admins had no way to delete what Carl stores about their workspace. Uninstalling clears channel knowledge, the activity and audit logs, skills and unread check-ins, and on hosted Carl the Slack token. Memories, schedules, connections and settings stay.

## Decision

A workspace admin or owner can delete everything. Hosted Carl asks on the dashboard's Delete data page. Self-hosted Carl has no dashboard, so an admin sends `delete workspace data`, reads the list, and sends it again with the workspace name. `keep workspace data` cancels in both. Both ask the admin to type the workspace name, and both say what goes, what stays and that it can't be undone.

### A 24-hour wait

A request starts nothing for 24 hours, and any admin can cancel it. Admins get a direct message when someone asks, cancels, or when deletion starts. Carl keeps working meanwhile.

We chose the wait because deletion can't be undone, one admin can ask for it, and a mistaken or hostile request is otherwise final at once. The cost is one stored timestamp and a timer. The case against it, that someone who wants the data gone now has to wait a day, is weaker: nothing new is exposed during that day.

### After an uninstall

On hosted Carl, an uninstall or a revoked bot token starts the same wipe, as the privacy policy and [0009](0009-data-storage-and-privacy.md) promise: within 24 hours. It waits 12 hours, so an accidental uninstall can be undone.

- The same organization installs Carl again within that time: nothing more is deleted. What an uninstall clears at once stays cleared.
- Another organization installs Carl: the wipe starts within about a minute, so it never works with the earlier owner's data. Its own installation stays, and what it saved in that minute goes too.
- A plan that renews doesn't stop this wipe, because nobody is left to be asked. The plan and the billing records stay.
- An admin's earlier request keeps its own, earlier time.

Self-hosted Carl doesn't do this. A revoked token there is often a token being replaced, and the data is in the operator's own account.

### What is stored, and what happens to it

| Where | What | Wipe |
| --- | --- | --- |
| `WorkspaceAgent` SQLite and keys | Settings, instructions, spend limits, sealed model keys, memories, channel knowledge, skills, published pages with every version, schedules, webhooks and run history, connections, sealed OAuth tokens and API keys, activity and audit logs, the workspace's copy of the ledger, event claims, the list of threads | Deleted |
| `ThreadAgent` SQLite, keys and alarms | Pending approvals with their tool arguments, task results, generated images, recent message IDs, browser state | Deleted |
| Open cloud browsers and code sandboxes | Temporary pages and files | Closed and destroyed |
| D1 `slack_installations`, `slack_knowledge_wipes`, `workspace_ai_settings`, `analytics_events` | Installation, bot token, workspace settings | Deleted |
| D1 `github_installations`, `auto_top_ups`, `analytics_clients` | Per organization | Deleted when the organization has no other workspace |
| D1 `orgs`, `balances`, `ledger_entries`, `subscriptions`, `checkout_attempts`, `saved_cards`, `auto_top_up_charges`, `stripe_events` | Money | Kept |
| D1 `user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`, `rate_limit` | Web sign-in | Kept |
| Queues | Jobs, which can hold a message's text | Dropped when delivered, and expired by Cloudflare within 14 days |
| Slack | Messages and files Carl posted | Kept |
| Cloudflare | Durable Object recovery points, D1 Time Travel, Worker logs with IDs and error codes | Expire within 30 days |

Billing records are kept for accounting, for as long as the organization's account exists and the law requires. The ledger is append-only and holds member and task IDs, never text. Sign-in accounts belong to people and the organization, not to one Slack workspace.

The D1 decisions live in `wipeTables` in `@carl/billing`. A test fails when a D1 table has no decision. Durable Object tables need none: the wipe reads the table list from SQLite and erases all of them.

### Order, and finishing after a crash

The request lives in the `WorkspaceAgent`, and a repeating timer runs it until it is gone. At the start Carl checks the request again, marks it started (from here it can't be cancelled), and then:

1. Wipes each thread: stop the running task, close the browser, destroy the sandbox, erase storage and the alarm.
2. Closes credit reservations that work left open, so none stay held.
3. Hosted: revokes the bot token and deletes the D1 rows.
4. Erases the workspace's own storage and writes the time it finished, in one transaction.

Every step can run again, so a crash only delays the next one.

### Nothing comes back

- While the wipe runs, new events, thread work, scheduled runs and approval clicks are refused. Pending approvals and schedules can no longer start anything.
- Afterwards the workspace keeps one value, the time the wipe finished. Events and messages from before it are dropped, and channel learning reads no history older than it.
- The `WorkspaceAgent` lists every thread before the thread stores anything. A thread that is not on the list of a wiped workspace erases itself before its next use.

### Slack and billing

Hosted Carl revokes its bot token and forgets the installation. Adding Carl to Slack again starts from nothing. Self-hosted Carl keeps its Slack app and Worker secrets, which the operator manages, and stays usable.

Carl never cancels or refunds a plan. While the organization's last workspace has a plan that renews, the request is refused with a link to Billing, and it is checked again when the wait ends. A cancelled plan can go ahead after the page says that unused days are not refunded. Remaining credits stay with the organization. Auto top-up is deleted.

## Consequences

- Threads last used before this release, and not among recent tasks or schedules, can't be listed. They hold message IDs and possibly an old approval request until they are used again, when they erase themselves.
- OAuth tokens at connected services are deleted, not revoked at the service, because Carl has no revocation for them yet. A GitHub App stays installed on GitHub until someone removes it there.
- A wipe needs Carl installed, because admin rights are checked in Slack. After an uninstall, hosted Carl deletes by himself. On self-hosted Carl the operator deletes the Worker's storage.
- Workspaces uninstalled before this release get no new uninstall event, so their data needs a separate clean-up.
- Erasing also removes the audit log, so Carl keeps no record of who asked. Admins have the direct messages.

## Alternatives considered

- Delete at once: simpler, but one click by one admin is final.
- Wipe at once on uninstall: an accidental uninstall would destroy everything, and the promise is 24 hours.
- Recreate the Durable Object under a new name: old objects can't be listed or deleted from a Worker, and their data would stay.
