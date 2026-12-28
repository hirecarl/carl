# 0026: Connect remote MCP servers from Slack

- Status: Proposed
- Partly superseded by [0028](0028-tools-at-scale.md) (tool loading and result size).
- Date: 2026-12-05
- Deciders: Maintainers
- Builds on: [0004](0004-agent-architecture.md), [0007](0007-integrations-mcp-and-github.md), [0012](0012-approvals-and-security.md), [0018](0018-paid-before-use.md), [0023](0023-coding-pilot-tool-loop-and-github.md)

## Context

Carl needs one way to read from Linear, Tavily and compatible remote servers. Linear uses OAuth. Tavily accepts a bearer API key. A Slack command starts either flow. Members can ask for a preset by name or select a custom connection with `use <name>`.

## Decision

### Connection setup

The pinned Cloudflare Agents SDK client handles Streamable HTTP, OAuth discovery, PKCE, dynamic registration or a Client ID Metadata Document (CIMD), and tool discovery. `WorkspaceAgent` owns the client, grants, cached tools and execution policy.

The agent Worker serves the signed connect link and OAuth callback in both modes. It serves the HTTPS CIMD directly. The Worker verifies the signed token before opening a workspace object for a connect link. For callbacks, it checks the hosted installation or matches the self-hosted bot's Slack workspace before opening the object. The workspace consumes the saved OAuth state when it handles the callback.

Setup links expire after 15 minutes and work once. The browser follows the SDK's OAuth authorization URL or shows a Tavily key form. The form posts the signed token with the key, and Carl rejects submissions marked cross-site. Carl posts workspace discovery summaries in the original thread.

Carl sends setup links, private summaries and answers, and admin-only notices by Slack DM. It acknowledges delivery in the original thread without including private details. When a request starts in a DM, Carl replies there directly. If Slack fails to open a DM, Carl sends a channel-level ephemeral reply to the requester.

Admins can set a unique custom name with `connect <url> as <name>`. The hostname supplies the default. Preset names and common names such as `github`, `api`, and `mcp` are reserved. When a repeat `connect` requests different visibility, Carl reports the saved visibility.

### Credentials and outbound requests

`MCP_TOKEN_ENCRYPTION_KEY` is a dedicated 32-byte base64 secret. HKDF derives separate AES-256-GCM and HMAC keys for credential envelopes and connect links. The envelope authenticates the workspace ID, connection ID and credential purpose as additional data. Carl stores bearer keys in `mcp_credentials` and uses an encrypted SDK provider for OAuth tokens, client information and PKCE verifiers. OAuth discovery metadata and expiring state identifiers contain public endpoints and flow references. A Tavily provider returns the decrypted key at request time so the SDK creates the bearer header. The SDK catalog never receives an API key as a persisted header.

Carl validates endpoint URLs and every HTTP destination, including OAuth metadata, registration, token requests and each redirect. Production endpoints require HTTPS. Userinfo, private or special-use IP literals and local hostnames are blocked. Explicit ports are allowed. The fetch wrapper follows at most five redirects and withholds credentials on cross-origin redirects. `MCP_ALLOW_PRIVATE_HOSTS=true` is for local development.

The pinned SDK drops the fetch callback when it serializes a connection and when `addMcpServer` forwards transport options. Before the SDK lifecycle starts, `WorkspaceAgent` disables automatic HTTP restore. Carl registers connections through `MCPClientManager.registerServer` with guarded fetch before connecting on demand. It rebuilds a pending OAuth transport with the same guard before handling a callback on a cold object. For development endpoints blocked by the SDK's built-in literal check, Carl registers an inert URL and assigns the validated local destination before the handshake.

### Tenancy and read-only execution

Workspace SQLite stores `mcp_connections`, `mcp_credentials`, `mcp_tools` and `mcp_tool_policy`. A connection carries its workspace, hosted org, visibility, owner, status and originating Slack thread. The workspace checks the current hosted org, connection ownership and status when supplying tool specs or executing calls. Slack `users.info` verifies the member is eligible once per task. Guests, Slack Connect strangers, and users from another team cannot use the connection. A schedule saves up to four connection IDs at creation. When it fires, Carl rechecks access and passes those IDs as `connectionIds` with the creator as `actor` ([0025](0025-scheduled-tasks.md)). A schedule with a private connection must post in the creator's DM. Disconnect removes the cached catalog, policy, credentials and SDK registration.

Presets ship with allow-lists of specific read-only tools. An admin can attest to a custom tool and revoke that attestation. The execution path checks the cached tool and validates the arguments against its schema. A destructive hint always prevents execution. A read-only hint alone grants no permission. Carl updates the catalog on connect, reconnect, and successful SDK tool-list refreshes. A failed refresh leaves the cached rows and discovery timestamps intact and emits a warning.

### Task loop and billing

`ThreadAgent` asks the workspace which connections a request can use. GitHub coding links take precedence. If the request names a preset ("what are my Linear issues") or says "use <name>", or a schedule passes a saved connection ID, Carl loads that connection's approved tools right away, with no routing call. Otherwise, if the member can use any active connection, the model gets a short catalog: each connection's name and a one-line summary that Carl writes (never the server's text), plus one `open_connection` tool. When the answer needs a service, the model opens it and gets only that connection's tools in the next step. This keeps tool schemas out of prompts that don't need them and doesn't require users to know which service to name. Opening a private connection makes the answer private. With no usable connection, or when selection fails, the request follows the existing task path. MCP replies include the thread history and saved facts that plain replies use. Tool selection reads the cached catalog without waiting for network activity. Operations that can change the grant or SDK connection run in order for that connection.

The MCP loop and coding runner share a single-step model loop that reserves credit before each model call and settles afterward. MCP tasks can use up to eight model steps, 12 external tool calls and three minutes. Carl exposes up to 24 tools in roughly 8 KiB of definitions and returns up to 16 KiB of text per tool call. The prompt treats tool descriptions and results as untrusted data and tells the model to cite links from the returned data. Carl renders labeled Slack links in model answers as plain URLs.

Carl meters model calls. Tavily bills usage against the customer's API key.

## Consequences

An expired or refused grant requires reconnection. A workspace admin or private connection owner can use `reconnect <id>` to get a new link. A regular mention leaves any active consent flow intact. Disconnect removes local credentials. Revocation at the vendor remains a separate operation.

This slice covers Streamable HTTP and Slack text commands. Writes and approvals, Slack App Home management, legacy SSE transport and local stdio remain future work.

## Alternatives considered

- Hosting callbacks in the web app would require that app in self-host mode.
- Persisting bearer headers via the SDK would store a reusable key in plaintext.
- A separate MCP client would duplicate transport, OAuth and discovery code already in the SDK.

## Sources

- [Cloudflare Agents MCP client](https://developers.cloudflare.com/agents/model-context-protocol/apis/client-api/)
- [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
- [Linear MCP server](https://linear.app/docs/mcp)
- [Tavily MCP](https://docs.tavily.com/documentation/mcp)
- [Slack `users.info`](https://docs.slack.dev/reference/methods/users.info/)
