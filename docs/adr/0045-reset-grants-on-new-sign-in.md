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

Signing in again to the same account also resets the overrides, so an admin has to allow those tools again. A scheduled task that relied on them asks until then. Carl resets the overrides before it tests the new sign-in or key. If an attempt fails, Carl keeps the tool names for the next connection confirmation and clears them after posting it. The message names tools that still exist and still ask for approval. Carl leaves out any tool whose access an admin has set since its reset.

The signed sign-in link carries the ID of the member who requested it, and Carl keeps it with the OAuth state for the callback. New credentials on a connection that has signed in before add a `reconnected` entry to the [audit trail](0040-workspace-audit-trail.md) with the names of up to 20 tools that ask again, even if the sign-in then fails after the reset. The entry names who requested the link, not who used it, because a link can be forwarded. Carl counts a connection as signed in before when it has cached tools, so one whose server listed none isn't logged. First sign-ins and links issued before this change add no entry.

## Alternatives considered

- Compare accounts: works only for servers that expose an identity, and each one does it differently.
- Reset only Always allow: `allow` runs with fewer checks, so it is the riskier one to carry over.
- Ask the admin during sign-in whether the account changed: adds a step, and the person signing in may not be an admin.
