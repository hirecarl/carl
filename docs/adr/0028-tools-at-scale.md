# 0028: Tools at scale: commands as tools, tool search, approvals and prompt caching

- Status: Proposed
- Date: 2026-12-05
- Deciders: Maintainers
- Builds on: [0007](0007-integrations-mcp-and-github.md), [0008](0008-models-and-metering.md), [0009](0009-data-storage-and-privacy.md), [0012](0012-approvals-and-security.md), [0013](0013-settings-in-app-home.md), [0018](0018-paid-before-use.md), [0021](0021-engineering-rules-and-quality-gates.md), [0025](0025-scheduled-tasks.md), [0027](0027-slack-agent-surfaces.md)
- Partly supersedes: [0026](0026-mcp-connections.md) (tool loading and result size)

## Context

### An incident with Carl's commands

In a DM, a member typed `connet linear` (a typo) and then `/linear connect`. Both messages reached the model, which invented setup steps for a third-party product. Carl's commands are exact-match text parsers that run before any model call, in this order: MCP commands, then schedule commands, then memory commands (`apps/agent/src/thread-agent.ts:87-115`). A message that no parser matches goes to a model that has no tools and does not know the commands exist (`thread-agent.ts:314-315`, `packages/core/src/agent/run-task.ts:132-140`).

The parsers accept these commands today:
- Connections (`apps/agent/src/mcp/commands.ts:20-25`, `68-101`): `connect <preset|URL> [as <name>] [private]`, `connections`, `reconnect|disconnect|enable|disable <id>`, `connection <id> allow|deny <tool>`. Permissions are checked in the workspace object: `connect` is admin-only, `disconnect` is allowed for an admin or the connection's owner, `reconnect` of a private connection is owner-only, and the rest are admin-only (`apps/agent/src/mcp/workspace.ts:230-265`).
- Schedules (`apps/agent/src/schedule-commands.ts:95-151`): a reminder or `every ...` request creates a draft with a preview; the creator saves it with `confirm` or drops it with `cancel`; `schedules` lists; `schedule run|pause|resume|delete <id>` manages one.
- Memory (`apps/agent/src/memory-commands.ts:15-46`): `remember that <fact>`, `memory` (or `memory list`), `memory edit <id> <fact>`, `memory delete <id>`. Facts are scoped to the conversation, not the workspace.

### How MCP tools reach the model today

- If the request names a preset, says `use <name>`, or carries a connection ID, that connection's approved tools are loaded at once. Otherwise the model gets a catalog of usable connections inside the description of one `open_connection` tool and opens a connection to receive its tools in the next step (`thread-agent.ts:272-300`, `packages/core/src/agent/mcp-task.ts:64-83`).
- Tool definitions are added until 24 tools or about 8 KiB; any tool that does not fit is skipped with `continue` and the model never learns it exists (`mcp-task.ts:34-35`, `97-120`, the `continue` at line 110). The budget is shared by every opened connection. The omission is logged only for the first step (`mcp-task.ts:199-200`).
- The tool set is rebuilt before every step (`mcp-task.ts:185-198`, `packages/core/src/agent/tool-loop.ts:39`): opening a connection adds tools and shrinks the catalog in `open_connection`'s description.
- Each tool result is kept in the conversation, truncated to 16 KiB (`packages/core/src/mcp/contracts.ts:31`, `mcp-task.ts:155-159`), and re-sent on every later step.
- No request sets `cacheControl` or `cache_control` (a search of `apps/` and `packages/` source finds none).
- The workspace already caches each connection's tools in SQLite (`mcp_tools`, `mcp_tool_policy` in `apps/agent/src/mcp/store.ts:64-73`), keeps at most 500 tools per connection, truncates descriptions to 600 bytes, and refreshes on connect, reconnect and the SDK's `listChanged` callback (`apps/agent/src/mcp/client.ts:80-95`, `170-200`).
- Scheduled runs never take the MCP path: `runSchedule` sets `prompt` and passes no connection route, and `executeTask` skips MCP when `prompt` is set without a route (`thread-agent.ts:170-172`, `272`). ADR 0026 describes schedules passing a saved connection ID; the code does not do this yet.

### Goal

Carl should support many connections without token use growing with the number of tools. Viktor, the product we compare with, claims "27 native integrations" plus "9,800+ tools via managed connectors", with an Off / Auto / Ask setting per tool ([Viktor integration permissions](https://viktor.com/docs/integration-permissions)).

### Cost arithmetic (estimates, not measurements)

From an internal research report, "Many connections and tools without token blowup" (2026-12-05, not published in this repository), section 9. Assumptions: 600 tokens per MCP tool definition, 10 tools per connection, 4,000 tokens of base context, a 4-step task, about 3.5 bytes per token, and a Sonnet-class model at $2 per million input tokens, $2.50 per million for 5-minute cache writes and $0.10 per million for cache reads.
- With the current design or with the meta-tools below, input stays at about 26,000 tokens for a 4-step task whether the workspace has 5 or 300 tools. Only loading every tool grows with the tool count (about 136,000 tokens at 50 tools).
- Tool results, not definitions, dominate. Three 16 KiB results add about 28,000 input tokens across the later steps of the same task. With 1,000-token previews they add about 6,000.
- With a stable cached prefix the same task costs about $0.02 instead of about $0.05 uncached.

### Where the code differs from the planning brief

The brief for this ADR assumed some behavior that the code does not have. This ADR follows the code:
1. There is no `forget` or `schedule cancel` command. Memory uses `memory delete <id>` and `memory edit <id> <fact>`, and facts belong to a conversation (`memory-commands.ts:15-46`). Schedules use `schedule run|pause|resume|delete <id>`; `confirm` and `cancel` only save or drop a draft (`schedule-commands.ts:102-138`). Connections also have `reconnect` and `connection <id> allow|deny <tool>` (`commands.ts:20-25`).
2. The Slack interactivity URL exists, but its handler only verifies the signature and returns `OK` (`apps/agent/src/ingress.ts:152-156`).
3. Scheduled runs never use MCP (`thread-agent.ts:170-172`, `272`), although ADR 0026 says schedules pass a connection ID.
4. The catalog and `open_connection` are used only when no service is named; preset and `use <name>` requests preload tools (`thread-agent.ts:272-300`).
5. Billing across an approval wait needs no new mechanism: the tool loop already reserves and settles each model step separately (`tool-loop.ts:42`, `101-120`).
6. Metering already prices cache reads and writes, with gaps listed in section 5 (`packages/metering/src/cost.ts:37-66`, `prices.ts:54-59`, `apps/agent/src/wiring/openrouter-stopped.ts:41-49`).
7. ADR 0009 defines no retention for a thread, only for a running task's working memory, so stored results follow the task (section 6).
8. ADR 0012 already sets a 24-hour expiry for approvals, which this ADR uses as the timeout.
9. The brief proposed defaulting `readOnlyHint` to Auto. This ADR keeps ADR 0026's rule that a read-only hint alone grants nothing (`docs/adr/0026-mcp-connections.md`), and makes unapproved tools Ask instead of blocked (section 4).

## Decision

Carl gets a fixed set of tools: his own commands plus three meta-tools for connections. Connection tools are found by search and called through one tool, large results become handles, writes go through a per-tool Off / Auto / Ask policy, and every request uses prompt caching with a stable prefix.

### 1. Carl's own commands become tools

About ten tools are always loaded, built from the existing parsers' command set:

| Tool | Parser equivalent | Default policy |
|---|---|---|
| `connect(target, name?, private?)` | `connect ...` | Auto (sends a setup link by DM) |
| `list_connections()` | `connections` | Auto |
| `manage_connection(id, action)` with `reconnect`, `enable`, `disable`, `disconnect` | same | Auto; `disconnect` is Ask |
| `set_tool_access(id, tool, allow\|deny)` | `connection <id> allow\|deny <tool>` | Auto |
| `create_schedule(request)` | reminder or `every ...` | Auto (creates a draft; the creator still replies `confirm`) |
| `list_schedules()` | `schedules` | Auto |
| `manage_schedule(id, action)` with `run`, `pause`, `resume`, `delete` | `schedule ...` | Auto; `delete` is Ask |
| `remember(fact)` | `remember that <fact>` | Auto |
| `list_memory()` | `memory` | Auto |
| `change_memory(id, edit\|delete, fact?)` | `memory edit\|delete` | Auto; `delete` is Ask |

- The executor calls the same `WorkspaceAgent` methods the parsers call (`mcpCommand`, `changeSchedule`, `changeChannelMemory` and the others in `apps/agent/src/workspace-agent.ts`). The actor is the task's member and org, never a model argument. Admin-only connect, owner-only private connections and the schedule and memory ownership rules stay in those methods. The prompt states no permission rules.
- The exact text parsers stay as a fast path that costs no model call. Every other message, including typos and slash-style phrasing, reaches the model, which now has the real tools and one instruction line: "Carl has no slash commands; use your tools to connect services, manage schedules and change memory." There is no fuzzy matcher.
- Requests that today use the plain `runTask` path use the tool loop instead, so a model with no tools is no longer the fallback.
- These tools are also offered on the MCP path, next to a connection's tools, so naming a service never hides them. Scheduled runs do not get them.
- An Ask action (`disconnect`, schedule `delete`, memory `delete`) posts an approval message (section 4) and runs only after a valid click. Where approvals are not available, the tool says so and nothing runs.

### 2. Fixed meta-tools replace `open_connection`

- `search_tools(query, connection?)` returns the top 5 matches across the workspace's enabled connections that the caller may use and whose policy is not Off. Each match has the tool name, a one-line description and a compact input schema, returned as tool-result text.
- `call_tool(name, arguments)` validates the arguments against the stored JSON Schema, applies the policy (section 4), and runs the tool through the existing `callMcpTool` path.
- `read_result` (section 6) is the third fixed tool.

- **As built:** a call name is `<connectionId>/<tool>`, taken from the search results. The system prompt lists the member's usable connections, sorted by name, with Carl-written summaries. A request that names a service (a preset or `use <name>`) adds one user-turn line naming it, so the system prompt stays the same for every task. A scheduled run searches and calls only the connections saved on its schedule. A call to a private connection makes the reply private. Validation errors name the failing location, never the argument values.

The `tools` array sent to the model is the same for every step of a task, and for every task in a workspace with the same deployment configuration. Prompt caching therefore holds on every provider, including OpenRouter, where Carl calls `/chat/completions` and cannot use native tool search. This removes the 8 KiB cut-off, and one task can use tools from two connections. The preset and `use <name>` fast paths no longer preload tools; the connection name becomes a `connection` filter hint for search. Searches and result reads count toward the task's step limit, not toward the 12 external tool calls.

### 3. Workspace tool index

The index extends the existing `mcp_tools` table in WorkspaceAgent SQLite: one row per tool with connection ID, name, description, input schema, annotations, policy and a content hash.
- **Refresh:** on connect, on reconnect, on MCP `notifications/tools/list_changed` when the server sends it (already handled by the SDK callback in `client.ts:80-95`), and lazily when a connection's rows are older than 24 hours. The refresh runs after the task that noticed the age, so search never waits on the network. If the server's `tools/list` result carries `ttlMs` (MCP 2026-07-28), the shorter of the two applies. 24 hours is chosen because tool lists change with vendor releases, not per request, and one `tools/list` call per connection per day is negligible. A failed refresh keeps the old rows, as today.
- **Ranking:** BM25 over the tool name, description and parameter names. Durable Object SQLite supports FTS5 ([docs](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), and verified in local workerd), so the index is an FTS5 table, `mcp_tool_search`, kept in sync with `mcp_tools` in the same transaction. It uses the `porter unicode61` tokenizer, with names and parameter names split into words and name words weighted highest. Query words are quoted, so no FTS syntax from the model reaches SQLite. The policy filter runs in process on the top 50 candidates, then the top 5 are returned.
- **As built:** `mcp_tools` gains `content_hash`, added to existing objects with `ALTER TABLE`. `discovered_at` is the refresh time. The lazy refresh runs through `ctx.waitUntil` after the MCP task replies. The agents SDK does not surface a `tools/list` `ttlMs`, so the fixed 24 hours applies. The policy is one function, `decideToolPolicy` (`packages/core/src/tool-policy.ts`), described in section 4.
- Searches with zero results are logged with the task ID and counts only, never the query text.

### 4. Per-tool policy: Off, Auto, Ask

This applies ADR 0012's policy to MCP tools and to Carl's own tools.
- **Defaults:** preset tools on the preset's curated read-only allow-list are Auto. Every other tool, including any tool from a custom URL, is Ask, whatever its annotations say: the MCP specification treats annotations as untrusted unless the server is trusted. `destructiveHint: true` is never Auto. An admin can set a tool to Auto with `connection <id> allow <tool>` and to Off with `deny`. Carl's own destructive commands (`disconnect`, schedule `delete`, memory `delete`) are Ask. This replaces ADR 0026's rule that unapproved custom tools cannot run at all: they now run after a member approves each call. Off tools never appear in search results.
- ADR 0012's rule still applies on top: after a task has read untrusted content, any write runs as Ask whatever its policy says.
- **Ask** posts a Slack message showing the tool, the connection and the exact arguments, with Approve and Reject buttons. The pending call and the task's working state are stored in the ThreadAgent's SQLite, and the task resumes when a button is clicked. The approval expires after 24 hours, as ADR 0012 requires, and the task then ends with a message. Only the requester or a workspace admin can approve, and only the first valid click counts.
- **As built:** `decideToolPolicy` and `decideCarlToolPolicy` (`packages/core/src/tool-policy.ts`) are the one policy for MCP tools and Carl's own tools. `search_tools` marks Ask tools with `approval: "required"`, and the workspace refuses an Ask call that was not approved. A task holds at most one Ask call at a time. The buttons are one `approval:` route in the interactivity router: it checks the click's workspace against the thread, enqueues a job within Slack's 3 seconds and returns an empty 200, and the queue consumer resumes the task. The approval row, its 24-hour timer and the task's state live in the ThreadAgent's SQLite, so there is no D1 migration. A click from anyone else gets an ephemeral refusal; a late click counts as expiry; a duplicate click or queue retry changes nothing. A scheduled run or a private reply sends the approval message by direct message to the requester.
- **CSV files across the wait:** files a task has already prepared are uploaded before the approval message is posted, with the reply's privacy. The resumed task starts with none. Carrying them would mean storing up to 3 MiB in one SQLite row.
- **Billing across the wait (ADR 0018):** the tool loop already reserves before each model step and settles or releases in the same step (`tool-loop.ts:42`, `101-120`). The model step that requested the call is settled before Carl waits, so no reservation is held during the wait. On resume, the next step reserves again; if the balance or a spend limit no longer allows it, the task ends with the usual limit message.
- Admin overrides per tool belong in App Home (ADR 0013) and are not part of the first build. Until then admins use `connection <id> allow|deny <tool>`.

### 5. Prompt caching with a stable prefix

The request prefix is ordered: Carl's tools (own tools plus meta-tools, sorted by name), system instructions, the connection list (sorted by name, Carl-written one-line summaries), then memory facts and the thread.
- **Anthropic:** explicit `cache_control` breakpoints through the AI SDK provider options, on the last tool definition, the end of the system block and the last message.
- **OpenRouter:** pass `cache_control` for Anthropic models and a `session_id` per Slack thread for sticky routing. Other providers cache automatically or not at all.
- **Metering today:** `actualModelCost` prices cache reads and writes from provider-reported `inputTokenDetails` (`cost.ts:37-66`), and the price table already has cache write and read rates for each Anthropic model (`packages/metering/src/prices.ts:27-46`). Reservations price all estimated input at the highest of the input and cache rates, so they stay an upper bound (`cost.ts:24-35`).
- **Metering gaps:** `quoteModelCost` always prices writes at the 5-minute rate, so breakpoints use the 5-minute TTL and 1-hour caching would need the TTL passed through. The price table now has the four Anthropic models routed through OpenRouter, at Anthropic's direct rates. `@openrouter/ai-sdk-provider` 3.1.0 reports cache writes on normal completions (`prompt_tokens_details.cache_write_tokens`) but counts them in `noCache` too, so a model middleware in `apps/agent/src/wiring/openrouter-usage.ts` subtracts them. The OpenRouter generation API has no cache-write field, only `native_tokens_cached` and `cache_discount` in USD ([docs](https://openrouter.ai/docs/api-reference/get-a-generation), read 2026-12-07), so a stopped OpenRouter step still prices writes at the plain input rate.

### 6. Large results become handles

- A result above 4 KiB (UTF-8) is stored in the ThreadAgent's SQLite (`task_results`). Smaller results stay inline. The model receives an untrusted-labeled preview of at most 3,500 bytes once quoted (about 1,000 tokens): for JSON, top-level fields with values over 200 characters cut and the first rows of the top-level array or of the object's first array field; otherwise the start of the text. It also gets the stored size and a handle, `r_` plus 10 random base32 characters, valid only within its task.
- JSON is stored one row per line, so pages and queries keep rows whole. The client keeps up to 256 KiB of one result (`mcpResultLimit`, 16 KiB before handles). A task stores at most 2 MiB; past that the model gets the preview and a note that the full result was not kept.
- `read_result(handle, offset?, query?)` is a fixed tool next to `search_tools` and `call_tool`. Without `query` it returns up to 3,500 bytes from the byte `offset`, cut on a UTF-8 boundary and at a line end when one is near, and the next offset. With `query` (1 to 200 characters) it returns up to 3,500 bytes of numbered lines containing any of its words, ignoring case. Reads count toward the step limit, not the 12-call limit.
- ADR 0009 defines retention for a running task's working memory, not for a thread. Stored results are task working memory: they are deleted in a `finally` when the MCP task finishes, fails or is stopped, rows older than 1 hour (a crashed task) are deleted when the ThreadAgent starts, and all storage goes on uninstall. A task waiting for approval (section 4) keeps its results through the wait; they are deleted when the approval is rejected or expires, or when the resumed task finishes. Bodies and handles are never logged; `mcp.result.stored` logs the byte size only.

### 7. Integrations

- Connecting any MCP server by URL stays the one integration mechanism (ADR 0007).
- Add presets for vendors' official remote MCP servers, each verified end to end before it ships: Notion, GitHub, Stripe, Linear (already a preset with Tavily, `packages/core/src/mcp/presets.ts:3`), Atlassian, HubSpot, Asana, Salesforce, Google Workspace, Microsoft 365 and Cloudflare. Several of these were seen only in search snippets, and some need pre-registered OAuth clients or licences.
- Aggregators (Pipedream, Arcade, Composio) can be connected as MCP URLs with the workspace's own account. They are not built in. Smithery shut down its MCP proxy and connection management on Oct 31, 2026, which is the lock-in risk this avoids.

## Later (not in this build)

- Cloudflare Code Mode: experimental, cannot pause for approvals yet, and a Workers Paid plan requirement is unverified.
- Embedding search, only if BM25 measurably misses on an evaluation set of real requests.
- Anthropic native `defer_loading` and tool search as an optimization for direct Anthropic only.

## Rollout

Each step is a separate pull request that can ship and be tested on its own.
1. Prompt caching and metering of cache tokens.
2. Carl's commands as tools.
3. Tool index with `search_tools` and `call_tool`, replacing `open_connection`.
4. Result handles and `read_result`.
5. Off / Auto / Ask with Slack approval buttons.

## Consequences

- A task that needs a connection tool spends one extra model step on `search_tools`. With a cached prefix that step mostly reads from the cache, and the tool list never changes, so the extra step costs less than the cache misses it removes.
- Approvals add latency and a new Slack interaction path to build, test and secure.
- The index can be up to 24 hours stale for servers that never send `list_changed`. A call to a removed tool fails with an error the model can see.
- Custom connections ask for approval on every call until an admin allows specific tools. This is slower for members, but a server that mislabels a write as read-only cannot run it unattended. The approval message shows the exact arguments, so a member can judge each call.
- A paused task keeps its working state in ThreadAgent storage for up to 24 hours. This is the longest Carl keeps task working memory under ADR 0009.
- `call_tool` gives up the provider's constrained decoding of each tool's arguments. Validation errors return to the model as tool results.
- Scheduled runs still cannot use connections until the schedule path passes a connection route, and an Ask tool in a scheduled run needs its creator to approve.

## Alternatives considered

- Load all tools: input grows with the tool count, and selection accuracy drops past 30 to 50 tools.
- Keep `open_connection`: silent truncation at 8 KiB, one connection at a time, and a tool list that changes mid-task and breaks caching.
- Provider-native tool search only: not available through Carl's OpenRouter path, which uses Chat Completions.
- A fuzzy command matcher: guesses at intent without context and still misses phrasing the model handles.
- Aggregator only: a paid dependency with lock-in, as Smithery's shutdown showed.
- Code Mode now: experimental, no approvals, and the plan requirement is unverified.

## Open questions

- Does OpenRouter pass `cache_control` through for each Anthropic route? The AI SDK provider does report cache writes (see section 5).
- How should a stopped OpenRouter step price cache writes, given the generation API does not report them?
- Does Code Mode require the Workers Paid plan?
- Will Google require agents to use its MCP servers from Feb 1, 2027, as its blog reportedly says?

## Sources

- Internal research report, "Many connections and tools without token blowup" (2026-12-05), not published in this repository. It marks which claims are unverified.
- [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [OpenRouter prompt caching](https://openrouter.ai/docs/features/prompt-caching)
- [MCP tools, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- [Slack interactivity](https://docs.slack.dev/interactivity/handling-user-interaction)
- [Viktor integration permissions](https://viktor.com/docs/integration-permissions)
- [Smithery](https://smithery.ai/future)
