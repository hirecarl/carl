# 0045: Reset granted tools when a connection signs in again

- Status: Proposed
- Date: 2026-12-24
- Deciders: Maintainers
- Amends: [0012](0012-approvals-and-security.md), [0043](0043-always-allow-from-approval-cards.md)

## Context

Reconnecting keeps a connection's ID, and tool overrides are stored by that ID. A member can sign in to a different account at the vendor, or paste another account's API key, and Carl would keep running the tools an admin allowed for the first account. MCP has no standard way to ask a server which account a token belongs to.

## Decision

When a connection gets a new approved OAuth sign-in or a new API key, delete its `allow` and Always allow overrides before Carl uses the new credentials. Those tools return to their default policy, which is Ask for anything outside a preset's curated reads. Keep `deny` overrides. The message that confirms the connection names the tools that ask again.

Reconnecting with credentials that still work, enabling a disabled connection, refreshing a token and cancelling a sign-in all keep the overrides.

Each approval card saves a grant at most once. If the queue delivers the click again after an admin cleared the grant, Carl runs the approved call and leaves the grant cleared.

## Consequences

Signing in again to the same account also resets the overrides, so an admin has to allow those tools again. A scheduled task that relied on them asks until then. Carl resets the overrides before it tests the new sign-in or key. If that attempt fails, for example on a mistyped key, the overrides are already gone and the message after a later success doesn't name them. The reset isn't in the audit trail, because Carl doesn't know which member opened the sign-in link.

## Alternatives considered

- Compare accounts: works only for servers that expose an identity, and each one does it differently.
- Reset only Always allow: `allow` runs with fewer checks, so it is the riskier one to carry over.
- Ask the admin during sign-in whether the account changed: adds a step, and the person signing in may not be an admin.
