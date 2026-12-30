# 0034: Schedule test runs, notes, run history and webhook triggers

- Status: Proposed
- Date: 2026-12-08
- Deciders: Ikem
- Builds on: [0012](0012-approvals-and-security.md), [0018](0018-paid-before-use.md), [0025](0025-scheduled-tasks.md), [0028](0028-tools-at-scale.md)

## Context

A member who confirms a schedule sees its prompt and cost, but not what a run will post until the first timer fires. Each run starts from nothing, so a weekly report can't say what changed since last week. Members can't see past runs or what they cost. Schedules only run on a timer, so Carl can't react when another app reports an event.

## Decision

### Test run after confirm

After `confirm` saves a recurring or webhook schedule, Carl runs it once in the confirm thread. It labels the run as a test, and the model's request says it is a test. The run goes through the normal runner and the reserve-and-settle path, charged to the creator. The preview says so. A test run never waits for approval. Connection tool calls carry `readOnly`, and the workspace refuses every tool that isn't a known read. A known read is on its preset's curated read list, not destructive, not denied and has a usable schema (`isKnownRead`, shared with `decideToolPolicy`). Tools allowed by an admin's `allow` are refused, because they may write. A refused call tells the model what a real run would do: call the tool, or ask the creator first. Notes aren't saved. Carl skips the test for one-off schedules, because the test would repeat the only run and charge twice. It also skips coding requests, which push a branch and open a pull request. A test run changes no schedule state, and a spend limit doesn't pause the schedule.

### Notes between runs

Each schedule has a `notes` column of up to 2,000 characters. Every scheduled run gets the notes as a separate user message labeled untrusted, because earlier runs may have written them after reading untrusted content. The `update_schedule_notes` tool replaces them. It is offered only in scheduled runs on the chat and MCP paths, and the schedule ID comes from the run, never from the model. Saving notes is Auto, because it changes only the schedule's own state. A run that resumes after an approval gets the tool again. Coding runs don't get it.

### Run history

`schedule_runs` stays the delivery state machine. It gains a `trigger` column (`timer`, `manual`, `webhook`) and a `payload` column. A new `schedule_history` table keeps the last 20 finished runs per schedule: occurrence, trigger (including `test`), outcome (`done`, `waiting`, `failed`, `limited`), settled cost and a permalink. Rows older than 30 days are removed with the other run rows. The runner wraps billing for the run's task ID and sums what it settles, so cost comes from the same reserve-and-settle path. Spend after a run resumes from an approval isn't counted. The link comes from one best-effort `chat.getPermalink` call for the run's thread. `schedule runs <id>` and the `list_schedule_runs` tool show the last 10 runs to members who can see the schedule in `schedules`. App Home has no schedules area, so this decision adds none.

### Webhook triggers

A schedule can run on a webhook as well as its timer (`schedule webhook <id>`), or instead of one (`on webhook <prompt>`, a `webhook` rule with no timer). The creator or a workspace admin or owner can create, rotate or delete the URL. The model's `schedule_webhook` tool asks before delete. The URL is `CARL_AGENT_URL/hooks/schedules/<workspace>/<schedule>/<secret>`, where the secret is 32 random bytes. Carl stores only its SHA-256 and compares hashes with `timingSafeEqual`. Carl sends the URL once, privately, to the member who asked. The model's tool result never contains it. Rotating replaces the hash, so the old URL stops working at once. A webhook-only schedule can't lose its URL; members delete the schedule instead.

The endpoint accepts only `application/json` bodies of up to 16 KiB. It checks `Content-Length`, then reads the stream with a cap. It answers `404` the same way for unknown schedules, missing webhooks and wrong secrets. It answers `409` for paused schedules and `429` with `Retry-After` after 10 accepted runs in a rolling hour. Carl checks the secret before the limit, so only holders of the URL use up the quota. An accepted request stores the compact JSON with a new `schedule_runs` row and enqueues it. If the send fails, the hourly recovery from 0025 sends it again. Webhook occurrence keys avoid timer and manual keys. The run gets the body as a separate user message labeled untrusted data from an outside sender, and the task counts as having read untrusted content. Per 0012, every write then asks the creator by DM. The payload is cleared when the run ends or the schedule is deleted. Billing is unchanged: the creator pays through the existing runner, member limits apply, and a limit pauses the schedule until the creator resumes it.

Connected-app events, such as Linear webhooks, use this generic endpoint. Carl doesn't verify app-specific signature headers, so the secret URL is the credential.

## Consequences

Members see a real result before the first timer, at the cost of one extra run. A test run can still post, upload files and read connected data. Notes and payloads give a prompt-injection path into later runs. Labeling them untrusted and making writes ask after a payload limits it, but doesn't remove it. Anyone with a webhook URL can spend the creator's credit up to 10 runs an hour. Rotation and the creator's spend limit bound the damage. A webhook to an uninstalled workspace returns `404` without starting its Durable Object, but each request still costs the installation lookup.

## Alternatives considered

- A dry run that only shows the planned tool calls would not show what the run posts.
- Per-app HMAC signatures (Linear, GitHub) need a secret and format per app; one secret URL works for any sender.
- Carrying the payload in the queue message would lose it if the send failed, so recovery could not resend it.
- Notes as channel memory facts would mix schedule state with what members saved, and other runs could read it.

## 2026-12-30: Unread recurring schedules

Carl counts the last 14 successful timer runs that each finished at least 24 hours ago. SQLite keeps their IDs and timestamps separately from the 30-day run history, along with up to 48 newer runs. A run that waits for approval counts when it finishes. If that tracking fails, followers still get the approval result.

Hourly cleanup reads up to five Slack thread pages per workspace and starts with the schedule that has made the most progress. It checks standalone threads newest first and scans a shared thread once from the oldest post due for a check. Completed checks survive new runs and expire after 48 hours. Cleanup stops at the first Slack error. A rate limit preserves the schedule's place. Other lookup failures move it behind the others until a lookup succeeds.

A person's reply or a reaction from someone other than Carl clears that run and earlier runs, even when the run is less than 24 hours old. For shared threads, Carl uses the timestamp of the reacted-to post. Before asking, Carl checks the newest run again if it was not part of the final scan. With no followers and no signs of a reader, Carl asks the creator once by DM. The schedule keeps running. A handover or a change to the prompt, timing rule, or destination starts a new count. Carl clears the tracked posts when the schedule stops or the workspace uninstalls him.
