# 0040: Record an audit trail of approvals and setting changes

- Status: Proposed
- Date: 2026-12-15

## Context

The dashboard's [Activity page](0039-web-dashboard.md) shows members their own tasks. Workspace admins need a record of who made approval decisions, who changed settings, and what usage settled.

## Decision

Write approval decisions and setting changes to an append-only SQLite table in the WorkspaceAgent. Store the Slack member ID, time, event type, and structured metadata. Include a Slack thread link for an approval when available. Keep the latest 1,000 entries for up to 90 days and clear them on uninstall.

Log changes to an existing schedule's webhook with the schedule ID. If a setting's audit write fails, log the error code and keep the setting change.

The hosted dashboard checks Slack membership and workspace admin access without a plan check. It reads settled charges for the selected workspace and top-ups for the organization that funds it from the existing billing ledgers. Skip zero-cost settlements and group charges by task and member using the latest paid settlement time. All events can show up to 200 spend entries alongside the retained audit events. The Spend filter shows up to 1,000 spend entries.

An admin can download the log as CSV from the Activity log page: a range of UTC days with the page's filter, up to 10,000 rows, newest first, in pages of 500. The agent checks admin access on every page, each export is recorded in the log, and cells that a spreadsheet would run as formulas are neutralized. An export holds no more than the log retains.

## Consequences

The log starts collecting decisions and settings changes when this ships. Existing settled charges and top-ups can appear immediately. Instructions, prompts, messages, tool arguments, and credentials stay out of the audit table.

## Alternatives considered

Worker logs record some changes but lack consistent workspace scoping and retention for this page.
