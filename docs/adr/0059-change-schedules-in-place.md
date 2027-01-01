# 0059: Change schedules in place from Slack

- Status: Proposed
- Date: 2027-01-01
- Deciders: Maintainers
- Builds on: [0025](0025-scheduled-tasks.md), [0034](0034-schedule-test-runs-notes-history-webhooks.md), [0052](0052-short-intervals-and-watches.md)

## Context

Changing a schedule's task, timing or model requires recreating it. The new schedule starts without the original's notes, run history, followers or webhook URL.

## Decision

The creator can change the task, clock timing or model from Slack. Only the creator can edit because runs use their connections and count toward their spending limits. An admin can offer a handover first.

Carl previews the change and its estimated cost. The draft expires after 30 minutes. When the creator confirms in the same thread, Carl checks the schedule's revision, model policy and connection access again. An edit invalidates earlier handover offers.

## Consequences

An edit keeps the schedule ID, destination, notes, run history, followers and webhook URL. A time edit keeps the end date when the new timing repeats and clears it when the new timing is a one-off. Paused schedules stay paused. A new time reactivates a finished schedule. Carl runs no automatic test for an edit.

Older runs can meet an edited schedule. A run stopped by a missing connection or model pauses the schedule only if the schedule still uses it. A run queued before a handover runs as the new owner once someone else has edited the schedule.

If a deployment is rolled back while an edit waits for `confirm`, the older version can't read that draft. `confirm` and `cancel` fail in that thread until the draft expires or is replaced.

Destination changes and editing from the web dashboard are left for later.

## Alternatives considered

- Recreate the schedule. That would require copying its history and subscriptions and replacing the webhook URL.
