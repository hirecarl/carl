# 0043: Always allow from approval cards

- Status: Accepted
- Date: 2026-12-21
- Deciders: Maintainers
- Amends: [0012](0012-approvals-and-security.md)
- Builds on: [0040](0040-workspace-audit-trail.md)

## Context

The connection `allow` command declares a tool safe to run as a read. An approval card can cover a write, so it needs a narrower grant.

## Decision

Slack workspace admins and owners can approve an eligible connection tool call and save an Always allow grant from the card. Carl checks the clicker's current role and connection access before saving. The workspace can hide the button in dashboard settings. Hiding it also disables clicks from older cards.

The grant applies to everyone who can use that connection. Carl asks again after reading outside content. The grant never qualifies a tool for a scheduled test run. Destructive tools and tools that send external messages stay on Ask. Eligible writes on pinned Linear, Atlassian, and ClickUp connections must use only the listed arguments. The grant mainly applies in DMs and scheduled runs. If Carl can read earlier channel messages for a new mention or recalls a fact, it still asks.

Carl saves the grant and its audit entry before continuing the paused task. Use `connection <id> ask <tool>` to clear an override and restore the default policy. Older agents see the grant as Off. Changes to button visibility also appear in the workspace activity log.

## Consequences

A search limited to matches from pinned preset endpoints preserves the grant. Custom search matches, connection tool results, earlier Carl replies, schedule lists, memory lists, and schedule notes require approval. Linked Slack context, recalled facts, and webhook or GitHub event payloads also require approval.
