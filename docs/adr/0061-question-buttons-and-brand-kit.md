# 0061: Question buttons and a brand kit

- Status: Proposed
- Date: 2027-01-01
- Deciders: Maintainers
- Builds on: [0012](0012-approvals-and-security.md), [0027](0027-slack-agent-surfaces.md), [0048](0048-office-files-in-the-analysis-sandbox.md)

## Context

When Carl needs one choice, the member has to type it. Files Carl makes don't look like the company's.

## Decision

**Question buttons.** Carl has an `ask_member` tool: one question and 2 to 4 options. It ends his turn, and the question is posted after the reply. It is offered only for a member's own Slack message, never to scheduled, test or API runs. The options are model-written, so they are shown as plain text and limited to 75 characters.

Only the member who was asked can press a button, once, within 24 hours. Typing a message closes the buttons. A press is the member's reply, but it is not typed by them: Carl does not read it as a command, and the run counts as outside text. Every write it leads to still needs approval, including tools an admin set to `allow`.

If a run from a press is stopped or fails before Carl can reply, he says so and asks the member to ask again. He does not run it twice, so a write is not asked for twice.

A question built from a private connection's data is not posted with buttons in a channel.

**Brand kit.** Admins save a logo, up to 4 colours, a font name and a short tone note: on the dashboard, or in App Home on self-hosted Carl (self-hosted installs can't add a logo yet, as an upload in Slack would need the `files:read` scope). The logo must be PNG or JPEG by content, up to 256 KB and 4,000 pixels a side. SVG is refused, because it can carry scripts and links. The kit is one row in the WorkspaceAgent, so a workspace wipe deletes it. The sandbox helpers apply it; the tone is told to the model only when a task is about to make a file, and a member can ask for a file without branding. PDFs and charts keep Carl's own font, since the sandbox cannot have every brand font.

## Consequences

Each task that can ask pays for a short tool definition. The thread's Durable Object keeps the question and who was asked until it expires, and a workspace wipe deletes it with the thread.

## Alternatives considered

- Treat a press as typed text. A model-written option could then confirm a schedule or skip an approval.
- Use Approve and Reject for choices. Approval is about one exact call, not a preference.
