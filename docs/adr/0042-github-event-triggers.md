# 0042: GitHub event triggers for scheduled tasks

- Status: Proposed
- Date: 2026-12-17
- Deciders: Ikem
- Builds on: [0025](0025-scheduled-tasks.md), [0034](0034-schedule-test-runs-notes-history-webhooks.md), [0023](0023-coding-pilot-tool-loop-and-github.md), [0012](0012-approvals-and-security.md)

## Context

Carl already has a GitHub App and can run a task when an outside sender posts to a schedule's webhook URL. A member who wants Carl to triage issues should be able to name the repository and event in Slack.

## Decision

The agent accepts signed GitHub App requests at `POST /github/webhook` when `GITHUB_WEBHOOK_SECRET` is set. It verifies the signature on the raw body, capped at 1 MiB. In hosted mode, the installation ID maps to Slack workspaces in the linked org. A self-hosted agent verifies the repository's installation with GitHub and uses its Slack workspace.

A GitHub schedule stores the repository, event and optional label filter. The pilot handles new issues, labels added to issues and new pull requests. Carl checks repository access before previewing a draft and starts listening after the creator confirms. The first run waits for an event.

Matching schedules use the webhook run queue and recovery. Each accepts up to 10 runs in a rolling hour. Carl keeps the GitHub delivery ID with the run to deduplicate redeliveries. The chat or MCP runner gets a trimmed event in a separate user message labeled untrusted. Writes ask the creator for approval, and the payload is cleared when the run finishes. The schedule uses the existing destination, creator billing, spend limits and hosted org check.

When the hourly limit makes Carl skip a GitHub event or Slack message, Carl DMs the schedule's creator at most once per rolling hour. Skipped events do not run later. Run history shows how many events the limit caused Carl to skip in the last 30 days and when it last skipped one. Carl keeps daily totals and the latest skip time without keeping event contents.

## Consequences

New apps registered through setup subscribe to Issues and Pull requests. Existing apps need the webhook enabled and its secret set on the agent. The app keeps its existing permissions. Members can see GitHub runs in schedule history. When a repository is renamed or transferred, the creator must recreate the schedule with its new `owner/repo`.

## Alternatives

- The generic webhook URL from 0034 still works for senders that can use a per-schedule URL. GitHub App events share one verified endpoint across installations.
- Linear webhooks can use the generic endpoint. Its MCP connection cannot register webhooks.
- Polling would add GitHub API calls and delay runs until the next poll.

## Amendment (2026-12-22)

The hosted dashboard shows when Carl last received a signed Issues or Pull requests event for each linked installation, even if no schedule matched. Hosted pings are acknowledged without storing anything. Self-hosted App Home shows when Carl last received a signed event with valid JSON, or whether a signed ping verified the webhook. Carl stores only timestamps, updates each at most once every five minutes, and records status in the background so schedule dispatch can proceed independently.

## Slack message triggers (2026-12-22)

A workspace member can confirm a schedule that matches a keyword or phrase in one public channel Carl has joined. Matching ignores case and runs of whitespace and uses Unicode word boundaries. Slack Connect channels, outside authors, thread replies, mentions of Carl and automated messages do not start runs.

The Slack event queue handles triggers even when channel learning is off. The workspace looks up active schedules for the channel and deduplicates runs by schedule, channel and message timestamp. Each schedule accepts ten runs per rolling hour. The creator pays for the runs, and results go to the schedule's usual destination.

Matched runs receive the message as untrusted data. Writes need the creator's approval. In runs started by a Slack message, GitHub event or webhook, an admin's `allow` (ADR 0028) covers only tools their server marks read-only, because people outside the schedule supply the text. The rule still applies after an approval resumes the run. Timer and manual runs without a payload keep using `allow` as before. The payload is cleared when the run finishes.
