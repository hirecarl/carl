# 0050: Connect any REST API

- Status: Proposed
- Date: 2026-12-29
- Deciders: Maintainers
- Extends: [0028](0028-tools-at-scale.md), [0041](0041-own-oauth-app-for-mcp.md)

## Context

Carl reaches outside services only through remote MCP servers. Many services, and most internal ones, have an HTTP API and no MCP server. An API gives Carl less to go on: no tool list unless someone wrote an OpenAPI document, no read-only hints, and nothing that stops a request from leaving the part of the API a member meant to share.

## Decision

A REST API is one more kind of connection. An admin gives a base URL, one credential and, optionally, an OpenAPI 3.x document. Carl turns the document's operations into tools for `search_tools` and `call_tool`. Without a document the connection has two tools: `get_request` and `send_request`.

### Storage

The connection is a row in `mcp_connections` with no preset. A new nullable column, `api`, holds the credential's type and the header or parameter name. The secret is sealed in `mcp_credentials` under a new kind, `rest-api`, and opens only for the connection and base URL it was entered for. Tools go in `mcp_tools`, with the method, path and place of each argument in `annotations`. Everything else about connections applies unchanged: shared or private, `disable`, `reconnect`, `disconnect`, allow and deny, approvals, the audit trail, schedules and test runs.

Older code ignores the column. After a rollback it sees a custom server with no credential, so it never sends the secret and asks before every tool.

### Setup

An admin starts with `connect api <base URL>` in Slack, by asking Carl, or in the dashboard. All of them lead to the signed one-time setup page, the only place that takes the credential: a bearer token, an API key in a named header or query parameter, or a username and password. A mistake shows the form again without using up the link.

The document comes from a public URL, fetched without the credential, or a file. Carl keeps the operations it read at setup and reads a document again only on reconnect, so an API can't change its tools later. A reconnect without a document keeps the operations. As in [ADR 0045](0045-reset-grants-on-new-sign-in.md), a new credential clears grants.

Carl ignores the document's `servers` and security settings. The admin's base URL and credential decide where requests go.

### What runs without asking

HTTP defines GET as safe, so Carl runs a GET without asking. Some APIs break that rule, so a GET still asks when any of these is true:

- The admin chose **Can change data, or not sure** at setup. Then every GET asks.
- The operation's ID or path has a word such as `delete`, `send` or `deactivate`.
- The path or a query value in this call has such a word, as in `?action=delete`.

An admin's `allow` on a GET operation turns these checks off for it. The word lists are a safety net, not proof. An API with a GET that changes data under a harmless name needs the setup choice or `connection <id> deny <tool>`.

HEAD isn't offered, because it returns nothing Carl can use. POST, PUT and PATCH ask until an admin allows that operation. DELETE and `send_request` always ask, even if an admin tries to allow them. Test runs of a schedule call only the GETs that run without asking.

An approval card shows the method, host and path, because an operation's name comes from the document. Carl stores that line with the approval and refuses the call if the operation has changed since.

### Requests

- **Address.** Every path is joined to the base URL and checked again after parsing. Carl refuses `.` and `..` segments in any encoding, backslashes, a second leading slash and fragments. The host goes through the same check as MCP URLs, which refuses private, loopback, link-local and internal addresses and anything but HTTPS.
- **Redirects.** A GET follows up to three redirects, only under the same base URL. Any other redirect, and every redirect of a write, is refused.
- **Credential.** Carl adds it last. Arguments can't set `Authorization`, `Cookie`, `Host`, forwarding or method-override headers, or the header or parameter that carries the key.
- **Results.** Responses count as untrusted text, including errors. Carl caps them at the MCP result limit, or 4 KiB for an error, leaves out content that isn't text, and replaces the credential wherever the API repeats it, as it is, percent-encoded or escaped in JSON. A basic auth username is replaced only when the password is too short to be the real secret. Network errors become fixed messages, because their text can include the address.
- **Writes that fail.** After a timeout, Carl says it doesn't know whether the request ran and tells the model not to retry it.
- **A refused credential.** HTTP 401 marks the connection as needing authorization.

### Limits on a document

4 MiB as JSON or 1 MiB as YAML, 500 operations with reads first, references inside the document only, 12 levels and 2,000 schemas per operation, 32 KiB of input schema per operation and 4 MiB for all of them. An operation whose body is too large keeps a plain open body. The setup message says how many operations were left out.

## Consequences

Any API with a static credential works, with or without a document. Results are only as good as the document: vague descriptions make tools hard to find.

Accepted limits:

- Workers can't show which address a name resolves to, so Carl can't detect a public name that points to a private address. Cloudflare's network doesn't route Worker requests to private addresses. Someone who runs `workerd` inside their own network doesn't have that protection.
- Carl doesn't test the credential at setup, because no request is known to be safe on every API. A wrong key shows up on the first call.
- An API that transforms the credential before repeating it, for example by hashing it, gets past the redaction.
- To replace a working key, disconnect and connect again, as for MCP servers with an API key.
- OAuth, request signing, file uploads, several credentials on one API and Swagger 2.0 aren't supported.

## Alternatives considered

- Separate tables and tools for APIs: clean, but it repeats visibility, approvals, grants and audit, and each copy could drift.
- Ask before every GET: safest, but every lookup would need a click, and people would approve without reading.
- Trust a read-only marker in the document: the document is untrusted text.
- Generate an MCP server from the document and connect to that: another service to host, holding the same secret.
- Let the document choose the host: a changed document could send the credential elsewhere.
