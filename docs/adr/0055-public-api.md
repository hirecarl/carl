# 0055: A public API, an MCP server and an OpenAI-compatible endpoint

- Status: Proposed
- Date: 2027-01-01
- Deciders: Maintainers
- Builds on: [0004](0004-agent-architecture.md), [0009](0009-data-storage-and-privacy.md), [0012](0012-approvals-and-security.md), [0018](0018-paid-before-use.md), [0039](0039-web-dashboard.md)

## Context

Members want to start Carl from scripts, from other AI apps and from tools that speak the OpenAI API. Carl stays in Slack: that is where approvals, receipts and follow-ups happen. An API token is also a new kind of secret. Whoever holds it can send Carl any text, and that text may come from outside.

## Decision

Three small front doors over one core. All are served by the agent Worker under `/v1` and take `Authorization: Bearer <token>`.

| Front door | Paths |
|---|---|
| REST | `POST /v1/tasks`, `GET /v1/tasks/:id`, `POST /v1/tasks/:id/stop` |
| MCP (Streamable HTTP) | `POST /v1/mcp` with the tools `ask_carl`, `check_task` and `stop_task` |
| OpenAI-compatible | `GET /v1/models`, `GET /v1/models/carl`, `POST /v1/chat/completions` |

### A request is a thread in the member's DM

Starting a task posts a short message in the member's direct messages with Carl, naming the token, and runs the request in that thread with the runner that answers Slack messages. So connections, tool policy, spend limits, reservations, receipts, approvals and Stop are the same code as in Slack. The task reads only its own new thread, plus what that member's Slack messages could already use. The member sees everything their tokens start.

The alternative was a second runner without Slack. It would need its own approvals, receipts and delivery, and a leaked token could be used without anyone seeing it.

### Approvals

A call that needs approval is **held in Slack, as today**. The task's status becomes `waiting_for_approval`, and it continues after the member decides. Nothing in the API can approve a call.

The text may come from outside, so a request counts as outside content from the start ([0012](0012-approvals-and-security.md)). Tools that may write always ask, even when an admin allowed them or someone pressed Always allow. Reads that run alone in Slack also run alone here.

Chat completions has no way to say "waiting". It returns the error `approval_required`, and the task finishes in Slack.

Two things are left out, because in Slack a member's own message is what allows them: coding tasks, which open a pull request without a card, and the cloud browser.

### Tokens

- A token is `carl_<workspace ID>_<256 random bits>`. The workspace ID routes the request; it is not secret. Carl stores only the SHA-256 hash, in that workspace's Durable Object, and shows the token once.
- A token belongs to one member of one workspace. It can expire after 30, 90 or 365 days, or never. A member can have 10.
- Members create and revoke their own at `/app/api`. Admins see and revoke every token, and turn API access on or off for the workspace. Access is off until an admin turns it on, because a token is a new way to reach company data. These changes go to the audit log in the same transaction, without the token's name.
- Every request checks that access is on, the token is live, the installation still belongs to the same organization, and Slack still lists the member as an active full member. That last answer is reused for a minute. If Slack can't answer, the request is refused.
- A token reads and stops only the tasks it started. Revoking a token doesn't stop a task that is already running; the member can stop it in Slack.

### Limits

Per token: 120 requests a minute, 60 new tasks an hour and 5 unfinished tasks. Per workspace: 600, 300 and 20. Request counts live in memory and start again if the Durable Object restarts. Task counts are stored. A body can be 128 KiB, and a request 32,000 characters.

`Idempotency-Key` works for starting a task and for chat completions. For 24 hours, the same token, key and request return the same task. The same key with a different request is refused.

Reading a task can wait up to 25 seconds for a change. `ask_carl` waits 45 seconds and then gives the task ID to check. Chat completions waits 5 minutes and then returns an error with the task ID. A task doesn't stop when its caller goes away.

### Protocols

- **MCP.** Carl answers the [2026-07-28 revision](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), which has no handshake, and clients that still send `initialize` (2025-03-26 to 2025-11-25). There are no sessions, and replies are plain JSON. Three tools need about 200 lines, so there is no new dependency. Sign-in with OAuth is left for later, so apps that accept only OAuth can't connect yet.
- **OpenAI.** The only model is `carl`, which uses the workspace's model. An option Carl can't follow is refused with `unsupported_parameter`; null and OpenAI's default values are accepted. Each request stands alone, so the messages it holds become one request to Carl.
- **Streaming.** `stream: true` works, but the answer arrives in one piece. The runner writes its stream to Slack, and a second live stream across Durable Objects isn't worth its complexity now. Comment lines keep the connection open until then.
- **Errors** have one shape everywhere: `{"error": {"code", "message", "type", "param"}}`. MCP tool failures use the protocol's `isError`.

### What is stored

The workspace's Durable Object keeps the request text until the task starts, and the answer for 24 hours after the task's last change. This is an exception to [0009](0009-data-storage-and-privacy.md): a caller has to be able to fetch its answer. Uninstalling deletes tokens and tasks. Logs hold IDs, status and error codes only.

### Self-hosting

**Hosted only at first.** Tokens are managed in the dashboard, which self-hosted Carl doesn't have, so its `/v1` paths answer 404. The core has no hosted-only parts, so an App Home panel can turn it on later.

## Consequences

- Heavy API use fills the member's DM with Carl. This is the price of every request being visible.
- A leaked token can spend up to its member's limit and read what that member's connections read alone. It can't write without a click in Slack.
- Files Carl makes are in the Slack thread, not in the API's answer.
- The Worker in front of hirecarl.com must forward `/v1/*` to the agent Worker before hosted customers can use this.
