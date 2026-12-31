# 0052: Short intervals and watching pages and feeds

- Status: Proposed
- Date: 2026-12-29
- Deciders: Maintainers
- Builds on: [0025](0025-scheduled-tasks.md), [0034](0034-schedule-test-runs-notes-history-webhooks.md), [0042](0042-github-event-triggers.md), [0046](0046-outside-runs-cannot-write-notes.md)

## Context

A schedule could repeat at most once a day, because its rule was a set of weekdays and one time. Nothing else set that floor. A member who wanted to know when a public page or feed changed had to pay for a model run every day to look.

Running often raises the cost of what a schedule already does. Every timed run pays for a model call and posts a message, a slow run can still be going when the next one is due, and a timer that fires late computes the next time from the one it missed.

## Decision

### Intervals

`every N minutes` or `every N hours` repeats a task, from 5 minutes to 24 hours. Runs fall on whole multiples of the interval since the Unix epoch, so they land on whole seconds in every time zone. The preview shows the most runs and the most model cost in a day.

An interval occurrence is skipped while another run of the schedule is queued or running. A run stuck for 15 minutes no longer blocks. A late timer resumes from now instead of replaying the occurrences it missed. While Carl is paused for the deployment, interval occurrences are skipped. Daily and weekly schedules behave as before.

### Watches

`watch <URL>` checks a public HTTPS page or an RSS or Atom feed every hour, or at a stated interval of 5 minutes to 24 hours. It starts a model run only when the content changed. A check without a change makes no model call, reserves nothing and posts nothing. A workspace can watch 20 addresses at once.

A check runs inside the workspace's timer callback. It sends `If-None-Match` and `If-Modified-Since` when the server gave validators. It allows 10 seconds, 1 MiB, five redirects, and HTML, plain text or feed XML. The first address and every redirect must pass the outbound URL checks of [0026](0026-mcp-connections.md), with private addresses refused even on self-host.

For a feed, a change is an entry whose ID Carl has not seen. It keeps hashes of the latest 500 IDs. For a page, Carl reads the text a visitor sees, taking `<main>` when it has enough, and leaves out scripts, styles, frames, comments, attributes and hidden elements. A change is a line added or removed, so reordering is not one. Carl keeps a hash of each line, up to 5,000, and the first 20,000 characters of text. It never keeps the whole response.

The first check, made when the member confirms, stores this baseline and reports nothing. Later runs get the new entries, or bounded excerpts of the lines that left and arrived. When a run is already going, or the schedule has started 10 change runs in the last hour, Carl keeps the old baseline, so the next check finds the change again. `schedule run <id>` starts a run with what the last check saw.

After three failed checks in a row, Carl sends the owner one DM. It checks less often, doubling the wait up to six hours, until a check succeeds. Resuming or handing over the schedule starts the count again. A watch has no webhook.

### Outside content

What a watch read is untrusted data from an outside sender. Its runs follow the rules for other outside-triggered runs: the data is a separate message labeled untrusted, writes ask the creator, an admin's `allow` covers only read-only tools, notes can't be saved, and a GitHub link in the prompt starts no coding run.

### Storage

An interval or watch rule is stored in a new nullable `cadence` column. Its `rule` column holds a webhook rule with no secret, and watch state lives in a new `schedule_watches` table. Their timers call their own callback. An older deployment can therefore read every row: it shows these schedules as webhook schedules and drops their timers without running them. After rolling forward, the hourly cleanup arms them again. Change runs use the existing `timer` trigger, so run history needs no migration.

## Consequences

An interval of 5 minutes can cost 288 runs a day. The preview says so, and member and workspace spend limits still apply and pause the schedule. A run waiting for approval does not count as running, so a frequent schedule that writes can ask many times.

Watches add requests from Carl to third-party sites, at most one per watch every 5 minutes. They run one after another in a workspace's timers, so slow sites can delay other timers by up to 10 seconds each.

A page that renders only with JavaScript can't be watched. A page that shows a clock or a visitor count in its text reports on every check, up to the hourly limit. A change is reported once: if its run fails, the history shows the failure and the change is not sent again.

## Alternatives considered

- Asking the model to look on every run costs money when nothing changed.
- A queue job per check would add a message every 5 minutes per watch and share consumers with chat replies.
- Hashing the raw response would report every build stamp and ad tag.
- A new rule kind in the `rule` column would stop an older deployment from listing any schedule.
