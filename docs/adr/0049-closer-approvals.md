# 0049: Grouped email approvals, clearer previews and audit

- Status: Proposed
- Date: 2026-12-29
- Deciders: Maintainers
- Amends: [0012](0012-approvals-and-security.md), [0028](0028-tools-at-scale.md), [0040](0040-workspace-audit-trail.md)

## Context

Sending one email to several people as separate copies cost one approval per copy, because a task holds one Ask call at a time. A click on an answered card did nothing, the audit trail didn't say which connection acted, and spreadsheet edits showed only raw arguments.

## Decision

**One approval for matching emails.** When one model step asks for several Gmail `send_message` calls, or several `create_draft` calls, on the same connection with the same subject, one approval covers them, up to 10. Only `to`, `cc`, `bcc`, `subject`, `body` and `htmlBody` are allowed; a call with anything else is asked about on its own. Recipients and bodies may differ, and the card lists every recipient and holds each email in full.

- The approval stores each call's ID and arguments. A button carries only the approval's ID, and Carl runs the stored calls and nothing else. Any other or changed call needs a new approval.
- The same decision rules as for one call apply: only the requester or an admin, within 24 hours, first click wins. Each call runs at most once, so a redelivered click sends nothing again.
- Calls run one after another, and a failed one doesn't stop the rest. Carl itself posts which ones weren't confirmed, and doesn't retry them.
- A grouped card never offers Always allow.
- Calls from different model steps are not grouped, because the task pauses at the end of the step that asked.

**Stale clicks.** A button on an answered or expired request tells that member, privately, who decided. The deciding member's own click arriving again says nothing.

**Audit.** An approval entry records the connection, as other entries do: a private connection by its ID alone. A grouped entry also records the number of calls.

**Previews.** Google Sheets `update_values`, `append_values`, `update_formulas`, `insert_dimension` and `batch_clear_values` show cells, new values and cleared ranges, matched by tool name and the exact argument names in Google's [published schemas](https://developers.google.com/workspace/sheets/api/reference/mcp/tools_list/update_values) and the server's `tools/list`, whether the server is a preset or connected by URL. `update_spreadsheet` keeps the plain argument list. So do ad changes: Meta publishes tool names for its ads MCP server but no argument schemas, and Google's Ads server can't change campaigns or budgets.

## Consequences

- A member can approve ten sends with one click, so the card must be read as a whole.
- If Carl restarts while a group is running, the rest of the group doesn't run, and no note is posted.

## Alternatives considered

- A batch argument on `call_tool`: changes the tool definition every task sends, to express what parallel calls already say.
- Grouping any tool's calls: one click would cover actions that are harder to compare than emails.
- Requiring identical bodies: rules out a greeting by name, and the card shows every body anyway.
