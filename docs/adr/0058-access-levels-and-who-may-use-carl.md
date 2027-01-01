# 0058: Read-only sharing, and who may use Carl

- Status: Proposed
- Date: 2027-01-01
- Deciders: Maintainers

## Context

A connection for the whole workspace gives every full member the same reach: anyone can ask for a change, and approve it. Teams want to share a connection for looking things up while few people change data. Admins also want to choose which members use Carl at all.

Guests, restricted accounts and people from other companies (Slack Connect) are already refused: Carl answers them with a short refusal, their connection calls fail, and they can't use the dashboard.

## Decision

### 1. A level on shared connections

A workspace connection has one level for other members: **read and write** (the default, and what existing connections get) or **read only**. The connection's owner and workspace admins can always write, with the same approvals as before. Private connections have no level, because only their owner uses them.

With read only, other members can call only tools Carl already treats as known reads: a preset's curated read list at the preset's own address, or a read of a REST API (ADR 0050). Anything else counts as a write, including a tool an admin set to `allow`, so a custom MCP server has no reads. A REST API set to ask before GET requests has none either.

The workspace checks the level inside the one method that every connection call goes through, just before the call. It reads the level at that moment and judges the member the call runs as:

- A call approved later runs as the member who asked. An admin who approves it does not lend their own level: approving is a yes to that member's request, and letting it raise their rights would make the level depend on who clicked. The admin can ask Carl themselves.
- A schedule runs as its owner, so handing it over moves it to the new owner's level.
- An Always allow grant does not make a write allowed, and does not stop a read being a read.
- Each call of a grouped approval is checked on its own.

A refused write never creates an approval card. The member is told who can make the change.

The owner or an admin changes the level with `connection <id> members read|write` in Slack, or on the connection's dashboard page. The level shows in `connections`, App Home and the dashboard, and each change is in the audit trail.

### 2. Who may use Carl

An admin chooses **everyone** (default) or **only chosen members** (up to 100). Admins can always use Carl, so no choice can lock them out. The setting is on the dashboard, and in App Home for self-hosted installs.

It is checked where work starts: messages to Carl (mentions, DMs, follow-ups and commands), the Stop and browser buttons, approval decisions, App Home, the dashboard, schedule runs (by owner), schedule handovers, followers and Slack message triggers (by who posted). A schedule whose owner was removed pauses and admins are told. A pending approval from a removed member is closed without running. A refused member gets one private note a day, and none for follow-ups that were not addressed to Carl. A task already running finishes.

If Carl cannot tell whether an unlisted member is an admin, it refuses them.

### 3. Guests stay refused

There is no setting to let guests in. It would open a door that is closed today, in several places, and needs its own decision. App Home, which showed guests the read-only settings, now shows them the refusal.

## Consequences

- Upgrades change nothing until someone changes a setting, except App Home for guests and Slack message triggers, which guests can no longer set off. The connection level is a new column that defaults to read and write.
- Rolling back to an older version removes both restrictions, because that version does not know them.
- Read only is strict for custom MCP servers. Loosening it needs a way for an admin to mark a tool as a read.
- GitHub access and the code sandbox are not connections and are not covered by the level.
- A Slack message trigger now ignores guests' messages, which it accepted before. When Slack can't say who wrote a message, the queue tries again and then drops it.

## Alternatives considered

- Hide write tools from the model only: a stored approval or schedule would still run them.
- Let the approver's level apply: simple to click through, and the level stops meaning anything once an admin approves by habit.
- Trust the server's `readOnlyHint`: Carl does not, for the reason in ADR 0028.
- Levels per member or per tool: more to manage than a 1 to 15 person team needs.
