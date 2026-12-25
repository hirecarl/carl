# 0046: Runs started by outside content can't write schedule notes

- Status: Proposed
- Date: 2026-12-24
- Deciders: Maintainers
- Amends: [0034](0034-schedule-test-runs-notes-history-webhooks.md)

## Context
ADR 0034 lets every scheduled run replace its notes without approval, and every later run receives them. A webhook body, GitHub event or Slack message comes from an outside sender ([0042](0042-github-event-triggers.md)). A sender who steers such a run could plant instructions that stay after it. The untrusted label limits this but doesn't remove it.

## Decision
In a run started by outside content, `update_schedule_notes` saves nothing and tells the model so.

The tool keeps its definition, so the prompt cache and the reservation estimate don't change. These runs still receive existing notes. A run resumed after an approval stays refused. Timer runs and manual runs without a payload save as before.

## Consequences
Outside senders can't write text that later runs receive as notes. The cost: event-triggered schedules can't carry state between runs, such as IDs already seen or running totals. A schedule with both a timer and a webhook saves notes only on its timer runs.

## Alternatives considered
- Ask the creator to approve each save: event runs can be frequent, and a member can miss a planted instruction in 2,000 characters of notes.
- Keep saving, with only the untrusted label: a planted instruction would reach every later run.
