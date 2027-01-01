# 0004: Agents SDK with a Durable Object per workspace and per thread

- Status: Proposed
- Date: 2026-12-02

## Context
Slack requires an HTTP 2xx acknowledgement within 3 seconds, while a Carl task can run for minutes. Each workspace needs isolated settings, MCP connections, memory, schedules and a usage ledger. Each thread needs its own working state and sandbox.

The Cloudflare Agents SDK (`agents`) gives us:
- Durable Objects with built-in SQLite, available on Free.
- `this.schedule` with cron strings, persisted and surviving eviction.
- A built-in MCP client with OAuth.
- Integration with the AI SDK.

## Decision
Three units, wired as follows:

1. **Ingress Worker** (stateless). It verifies the request signature, acknowledges within 3 seconds, and enqueues to a **Queue**.
2. **Queue consumer.** It routes each job to the right agent. Before running a Slack message job, it claims the Slack event ID in `WorkspaceAgent` for 24 hours. A retry of the same queue message can reuse that claim. The consumer drops separate queue messages for the same Slack event while the claim is live.
3. **`WorkspaceAgent`**, one Durable Object per chat workspace (Slack `team_id`). It owns:
   - settings and tool policy
   - MCP connections and their tokens
   - memory facts
   - schedules
   - the usage ledger and caps
4. **`ThreadAgent`**, one Durable Object per conversation (`team:channel:thread_ts`). It runs the agent loop (AI SDK `streamText` with tools), streams progress to Slack, holds short-lived working state, and owns the thread's sandbox handle. It asks `WorkspaceAgent` for policy, budget reservations and tools.

Schedules fire in `WorkspaceAgent`, which starts a `ThreadAgent` run exactly as a human request would.

## Consequences
- Tenant isolation is physical: a workspace's data lives in its own SQLite and is never filtered out of a shared table. This is the strongest guarantee we can offer an open-source audience.
- Long tasks survive restarts, because state lives in Durable Object storage.
- Cross-workspace analytics need an export into D1 (usage metadata only).
- Risk: the Agents SDK is pre-1.0 (the docs mention v0.20). We pin the version and wrap it behind our own interfaces in `core/`.

## Alternatives considered
- Workflows for the agent loop: durable steps are a good fit, but there is no MCP client, scheduling or state sync. Revisit for very long jobs.
- Stateless Workers plus D1 only: we would rebuild locking, scheduling and per-tenant isolation by hand.
