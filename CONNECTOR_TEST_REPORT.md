# Carl MCP connector test report

Tested December 18, 2026, against `origin/main` at `d9710ce790da58d54b425a50816e1502bdf2d87f`. Live MCP and logo requests ran at 10:45 UTC. Presets came from [presets.ts](packages/core/src/mcp/presets.ts#L1102) and logo mappings from [service-logo.tsx](apps/web/app/service-logo.tsx#L30).

| Connector                     | 1. Server up | 2. OAuth discovery | 3. Preset matches                                    | 4. Read-only tools | 5. Deployed official logo     |
| ----------------------------- | ------------ | ------------------ | ---------------------------------------------------- | ------------------ | ----------------------------- |
| GitLab (`gitlab`)             | Pass         | Pass               | Pass                                                 | Pass (14/14)       | [Fail](#gitlab-logo)          |
| incident.io (`incident-io`)   | Pass         | Pass               | Pass                                                 | Pass (3/3)         | Pass                          |
| Plain (`plain-support`)       | Pass         | Pass               | Pass                                                 | Pass (6/6)         | Pass                          |
| Apollo (`apollo-io`)          | Pass         | Pass               | Pass                                                 | Pass (3/3)         | Pass                          |
| Klaviyo (`klaviyo`)           | Pass         | Pass               | Pass                                                 | Pass (14/14)       | Pass                          |
| Superhuman Docs (`coda-docs`) | Pass         | Pass               | [Fail](#superhuman-docs-token-client-authentication) | Pass (5/5)         | [Fail](#superhuman-docs-logo) |
| Hex (`hex-tech`)              | Pass         | Pass               | Pass                                                 | Pass (2/2)         | Pass                          |

## Requests and evidence

I sent both requests below as separate POSTs to each MCP URL with `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Requests sent no credentials and captured the first response without following redirects.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"carl-connector-test","version":"1.0.0"}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
```

Both POSTs returned HTTP/2 `401` and the same challenge for each connector. The `resource_metadata` URL in every challenge returned HTTP/2 `200` with JSON. Its `resource` matched the exact preset URL and its `authorization_servers` led to the authorization metadata below. Every authorization metadata GET listed the authorization and token endpoints, dynamic client registration, and PKCE `S256`. Every preset uses `auth: "oauth"` and leaves `oauthClient` unset. Check 2 covers advertised discovery fields. Check 3 also compares Carl's client authentication with the vendor's.

Tool results use current vendor docs because each anonymous `tools/list` was blocked. The docs describe all 47 entries as reads or lookups. I found no documented write, send, or delete action in these sets. Each deployed logo GET returned HTTP/2 `200` and matched the repo file byte for byte. The logo check also compares the image visually with the vendor's mark.

### GitLab

- POST `https://gitlab.com/api/v4/mcp` returned `Content-Type: application/json` and `WWW-Authenticate: Bearer realm="GitLab", scope="mcp", resource_metadata="https://gitlab.com/.well-known/oauth-protected-resource/api/v4/mcp"`.
- GET `https://gitlab.com/.well-known/oauth-authorization-server` returned `200` with `Content-Type: application/json; charset=utf-8`. It listed `https://gitlab.com/oauth/authorize`, `https://gitlab.com/oauth/token`, and `https://gitlab.com/oauth/register`. PKCE methods were `["plain","S256"]`. The registration route matches the setup guide. [GitLab MCP setup](https://docs.gitlab.com/user/model_context_protocol/mcp_server/)
- Six core tools retrieve or list project, group, milestone, and label data (`get_project`, `list_projects`, `get_group`, `list_groups`, `list_milestones`, `search_labels`). Three read work items or their types (`get_work_item`, `list_work_items`, `get_work_item_types`), two read merge requests (`get_merge_request`, `list_merge_requests`), and three list repository metadata (`list_branches`, `list_releases`, `list_tags`). [Core tools](https://docs.gitlab.com/user/model_context_protocol/mcp_server_tools_core/), [work items](https://docs.gitlab.com/user/model_context_protocol/mcp_server_tools_work_items/), [merge requests](https://docs.gitlab.com/user/model_context_protocol/mcp_server_tools_merge_requests/), [repository tools](https://docs.gitlab.com/user/model_context_protocol/mcp_server_tools_repository/)

### incident.io

- POST `https://mcp.incident.io/mcp` returned `Content-Type: text/plain; charset=utf-8` and `WWW-Authenticate: Bearer resource_metadata="https://mcp.incident.io/mcp/.well-known/oauth-protected-resource"`.
- GET `https://mcp.incident.io/.well-known/oauth-authorization-server/mcp` returned `200` with `Content-Type: application/json`. The issuer includes `/mcp`. It listed `https://app.incident.io/auth/plugin/authorize`, `https://app.incident.io/auth/plugin/token`, `https://mcp.incident.io/mcp/oauth/register`, and `client_id_metadata_document_supported: true`. The preset matches the documented remote server. [Remote MCP setup and tool reference](https://docs.incident.io/ai/remote-mcp)
- `incident_stats` aggregates incident and workload data, `post_incident_task_list` lists checklist tasks, and `schedule_show` reads shifts and overrides. [Tool reference](https://docs.incident.io/ai/remote-mcp)
- GET `https://hirecarl.com/assets/logos/incident-io.png` returned `Content-Type: image/png`. The white flame on the orange tile matches the vendor's app icon. [Brand center](https://incident.io/brand), [vendor icon](https://incident.io/icons/icon-192x192.png)

### Plain

- POST `https://mcp.plain.com/mcp` returned `WWW-Authenticate: Bearer resource_metadata="https://mcp.plain.com/.well-known/oauth-protected-resource/mcp", scope="openid offline_access", scope_mode="require_all"`.
- GET `https://signin.auth.plain.com/.well-known/oauth-authorization-server` returned `200` with `Content-Type: application/json; charset=utf-8`. It listed `https://signin.auth.plain.com/oauth2/authorize`, `https://signin.auth.plain.com/oauth2/token`, `https://signin.auth.plain.com/oauth2/register`, and `client_id_metadata_document_supported: true`. The preset matches the documented URL and OAuth method. [Plain MCP setup](https://plain.com/docs/integrations/mcp-server)
- The vendor's MCP migration guide uses `getMyWorkspace` to retrieve workspace identity and `getLabels`, `getThreadFieldSchemas`, `businessHoursSchedules`, `serviceLevelAgreementPolicies`, and `tiers` to inspect existing settings. [Plain MCP migration guide](https://plain.com/docs/product/integrations/zendesk-migration#2-check-plain)
- GET `https://hirecarl.com/assets/logos/plain-support.svg` returned `Content-Type: image/svg+xml`. The green P matches Plain's site icon. [Plain site](https://plain.com/), [vendor icon](https://plain.com/icon.svg?icon.0y_sar9k3t59h.svg)

### Apollo

- POST `https://mcp.apollo.io/mcp` returned `Content-Type: application/json; charset=utf-8` and `WWW-Authenticate: Bearer realm="Apollo.io", resource_metadata="https://mcp.apollo.io/.well-known/oauth-protected-resource"`, followed by a `scope` parameter listing Apollo permissions.
- GET `https://mcp.apollo.io/.well-known/oauth-authorization-server` returned `200` with `Content-Type: application/json; charset=utf-8`. It listed `https://mcp.apollo.io/mcp/oauth_metadata/redirect_to_authorize`, `https://mcp.apollo.io/api/v1/oauth/token`, `https://mcp.apollo.io/api/v1/oauth/applications/register_oauth_client`, and `client_id_metadata_document_supported: true`. Apollo documents the same MCP URL and OAuth method. [Apollo MCP setup](https://docs.apollo.io/docs/apollo-mcp)
- `apollo_mixed_people_api_search` searches people and `apollo_emailer_campaigns_search` finds outreach sequences. The official prospecting guide describes `apollo_organizations_lookup` as a free, lightweight company lookup and says to check the live tool list for availability. All three are documented reads. [Official plugin tool reference](https://github.com/apolloio/apollo-mcp-plugin#underlying-apollo-tools-referenced-by-the-skills), [prospecting guide](https://github.com/apolloio/apollo-mcp-plugin/blob/main/skills/prospect/SKILL.md)
- GET `https://hirecarl.com/assets/logos/apollo-io.png` returned `Content-Type: image/png`. The black pinwheel on the yellow-green tile matches Apollo's site icon. [Apollo site](https://www.apollo.io/), [vendor icon](https://www.apollo.io/icon.svg?icon.11df6mby0rn6l.svg)

### Klaviyo

- POST `https://mcp.klaviyo.com/mcp` returned `WWW-Authenticate: Bearer realm="OAuth", resource_metadata="https://mcp.klaviyo.com/.well-known/oauth-protected-resource/mcp"`.
- GET `https://mcp.klaviyo.com/.well-known/oauth-authorization-server` returned `200` with `Content-Type: application/json`. It listed `https://mcp.klaviyo.com/authorize`, `https://mcp.klaviyo.com/token`, `https://mcp.klaviyo.com/register`, and `client_id_metadata_document_supported: true`. The preset matches Klaviyo's remote OAuth setup. [Klaviyo MCP setup](https://developers.klaviyo.com/en/docs/connect_to_the_klaviyo_mcp_server)
- Klaviyo marks all 14 as read-only and available remotely. Reporting and flows (`get_campaign_report`, `get_flow_report`, `get_flows`, `get_flow`), event metrics (`get_metrics`, `get_metric`), lists and segments (`get_lists`, `get_list`, `get_segments`, `get_segment`), and catalog items and categories (`get_catalog_items`, `get_catalog_item`, `get_catalog_categories`, `get_catalog_category`). [Available tools](https://developers.klaviyo.com/en/docs/klaviyo_mcp_server_available_tools)
- GET `https://hirecarl.com/assets/logos/klaviyo.png` returned `Content-Type: image/png`. The black flag matches Klaviyo's site icon. [Klaviyo site](https://www.klaviyo.com/), [vendor icon](https://www.klaviyo.com/icons/icon-192x192.png)

### Superhuman Docs

- POST `https://docs.superhuman.com/apis/mcp` returned `Content-Type: application/json; charset=utf-8` and `WWW-Authenticate: Bearer realm="mcp", resource_metadata="https://docs.superhuman.com/.well-known/oauth-protected-resource/apis/mcp", scope="mcp:all"`. The preset uses the current URL after the move from `coda.io`. [Superhuman Docs MCP security guide](https://help.superhuman.com/hc/en-us/articles/46210118248205-Security-recommendations-for-the-Docs-MCP)
- GET `https://id.superhuman.com/.well-known/oauth-authorization-server` returned `200` with `Content-Type: application/json`. It listed `https://id.superhuman.com/tokens/v4/api/oauth2/authorize`, `https://id.superhuman.com/tokens/v4/api/oauth2/token`, and `https://id.superhuman.com/tokens/v4/api/oauth2/register`. See the client authentication finding below.
- The tool catalog lists `search` for finding content or recent docs, `url_convert` for translating links and resource URIs, `document_outline` for doc structure, `page_describe` for page metadata, and `schema_explain` for table and column relationships. [Official MCP tool catalog](https://docs.superhuman.com/@bharat-batra/tools-and-endpoints)

### Hex

- POST `https://app.hex.tech/mcp` returned `WWW-Authenticate: Bearer error="unauthorized", error_description="Authorization needed", resource_metadata="https://app.hex.tech/.well-known/oauth-protected-resource"`.
- GET `https://auth.app.hex.tech/.well-known/oauth-authorization-server` returned `200` with `Content-Type: application/json; charset=utf-8`. It listed `https://auth.app.hex.tech/oauth2/authorize`, `https://auth.app.hex.tech/oauth2/token`, and `https://auth.app.hex.tech/oauth2/register`. Hex documents the preset URL for its default region and OAuth sign-in. [Hex MCP setup](https://learn.hex.tech/docs/api-integrations/mcp-server)
- `search_projects` finds projects and `get_project` retrieves project metadata. The vendor lists them under different tool groups, so verify availability for the intended role. [Hex MCP tools and roles](https://learn.hex.tech/docs/api-integrations/mcp-server#roles-and-licensing)
- GET `https://hirecarl.com/assets/logos/hex-tech.svg` returned `Content-Type: image/svg+xml`. The pink HEX lettering on the dark tile matches the vendor's site icon. [Hex site](https://hex.tech/), [vendor icon](https://hex.tech/favicon.svg)

## Failures and doubts

### GitLab logo

GET `https://hirecarl.com/assets/logos/gitlab.svg` returned HTTP/2 `200`, `Content-Type: image/svg+xml`, and `ETag: "d14dff5bb5a67f9285a10cd8ca84357b"`. Carl's SVG has one fill, `#FC6D26`. GET `https://about.gitlab.com/images/press/gitlab-logo-500-rgb.svg` returned HTTP/2 `200` with `Content-Type: image/svg+xml` and a three-color tanuki. GitLab's press kit lists black and white single-color variants. The orange-only treatment differs from those and from the full-color mark. [GitLab press kit](https://about.gitlab.com/press/press-kit/), [brand guidance](https://design.gitlab.com/get-started/brand-assets/)

### GitLab token authentication metadata

GET `https://gitlab.com/.well-known/oauth-authorization-server` returned HTTP/2 `200` with `Content-Type: application/json; charset=utf-8` and advertised only `client_secret_basic` and `client_secret_post` for token endpoint authentication. The vendor's MCP guide documents dynamic registration, and GET `https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/controllers/oauth/dynamic_registrations_controller.rb` returned HTTP/2 `200` with `Content-Type: text/plain; charset=utf-8` and code that creates public clients and returns `token_endpoint_auth_method: "none"`. That supports the preset's path despite the metadata omission. Carl's actual registration and token exchange still need a live run. [GitLab MCP authentication](https://docs.gitlab.com/user/model_context_protocol/mcp_server/#authentication), [GitLab registration source](https://gitlab.com/gitlab-org/gitlab/-/blob/master/app/controllers/oauth/dynamic_registrations_controller.rb)

### Plain regional fallback

GET `https://mcp.plain.com/.well-known/oauth-protected-resource` returned HTTP/2 `302` with `Content-Type: text/html` and `Location: https://mcp.uk.plain.com:443/.well-known/oauth-protected-resource/mcp`. GET of that target returned `200` with `Content-Type: application/json` and identified `https://mcp.plain.com/mcp` as the resource. The path advertised in the challenge and Plain's docs returned `200` directly. The POST to the preset URL also stayed on its original host. [Plain setup and metadata URL](https://plain.com/docs/getting-started)

### Apollo organization lookup availability

POST `tools/list` to `https://mcp.apollo.io/mcp` returned HTTP/2 `401` with `Content-Type: application/json; charset=utf-8` and the Apollo Bearer challenge above. Apollo's official prospecting guide documents the exact name `apollo_organizations_lookup` but makes its use conditional on being listed for the connection. Check 4 passes on the published evidence. Availability for Carl's Apollo user remains unverified. [Apollo prospecting guide](https://github.com/apolloio/apollo-mcp-plugin/blob/main/skills/prospect/SKILL.md), [Apollo MCP availability](https://docs.apollo.io/docs/apollo-mcp)

### Klaviyo OpenID fallback

GET `https://mcp.klaviyo.com/.well-known/openid-configuration` returned HTTP/2 `404` with `Content-Type: text/plain; charset=UTF-8`. The OAuth authorization-server metadata URL returned `200` and advertised the documented dynamic registration flow. [Klaviyo MCP setup](https://developers.klaviyo.com/en/docs/connect_to_the_klaviyo_mcp_server)

### Superhuman Docs token client authentication

GET `https://id.superhuman.com/.well-known/oauth-authorization-server` returned HTTP/2 `200` with `Content-Type: application/json` and `"token_endpoint_auth_methods_supported":["client_secret_post"]`. It also advertised a registration endpoint and PKCE `S256`, satisfying check 2. Carl submits `token_endpoint_auth_method: "none"` for this preset and has no preset OAuth client configured. The declared method disagrees with Carl's request. Public metadata leaves open whether registration would accept `none` or return usable client credentials, so this fails the advertised compatibility check without establishing a live sign-in failure. [Carl client metadata](apps/agent/src/mcp/oauth.ts#L77), [Superhuman Docs MCP setup](https://help.superhuman.com/hc/en-us/articles/46210076980365-Connect-to-the-Superhuman-Docs-MCP)

### Superhuman Docs discovery fallbacks

GET `https://docs.superhuman.com/.well-known/oauth-protected-resource` returned HTTP/2 `404` with `Content-Type: text/html; charset=utf-8`. GET `https://id.superhuman.com/.well-known/openid-configuration` returned HTTP/2 `403` with `Content-Type: application/xml`, `Server: AmazonS3`, and `X-Cache: Error from cloudfront`. The resource route in the challenge and the OAuth authorization-server metadata route both returned `200`. [Superhuman Docs MCP setup](https://help.superhuman.com/hc/en-us/articles/46210076980365-Connect-to-the-Superhuman-Docs-MCP)

### Superhuman Docs tool catalog redirect and name discrepancy

GET `https://coda.io/resources/mcp/tools-and-endpoints` returned HTTP/2 `301` with `Content-Type: text/plain; charset=utf-8` and `Location: https://coda.io/@bharat-batra/tools-and-endpoints`. The latter returned HTTP/2 `307` with `Location: https://docs.superhuman.com/@bharat-batra/tools-and-endpoints`, which returned `200` with `Content-Type: text/html; charset=utf-8`. The current catalog lists the preset's `url_convert` and describes its decode action. The general usage guide still refers to `url_decode`. A direct GET of the guide returned `403` with `Content-Type: text/html; charset=UTF-8` and `CF-Mitigated: challenge`. The guide was readable through web search. I used the exact name in its linked tool catalog to grade check 4. [Usage guide](https://help.superhuman.com/hc/en-us/articles/46210102879629-Using-the-Superhuman-Docs-MCP), [current tool catalog](https://docs.superhuman.com/@bharat-batra/tools-and-endpoints)

### Superhuman Docs logo

GET `https://hirecarl.com/assets/logos/coda-docs.png` returned HTTP/2 `200`, `Content-Type: image/png`, and `ETag: "f47058eb21b59c58ab3334a6f5998581"`. It shows the former coral Coda C. GET `https://superhuman.com/docs` returned HTTP/2 `200` with `Content-Type: text/html; charset=utf-8`. The page includes a separate Docs mark with two lines on a folded page, labeled `docs-logo-mark-standalone-icon`. The current Superhuman Docs Slack listing uses that shape as well. [Superhuman Docs product page](https://superhuman.com/docs), [Superhuman Docs Slack listing](https://app.slack.com/marketplace/A0133KXMHNE-coda)

## Repository checks

`pnpm install --frozen-lockfile` passed (exit 0) with Node `v22.23.4` and pnpm `12.10.1`. The install covered all 12 workspace projects and reported `Lockfile is up to date, resolution step is skipped`.

`pnpm check` failed (exit 1) in `format:check`. All 422 file warnings were under local `.claude/worktrees/`. The output below shows where the command stopped before type checking.

```text
$ pnpm format:check && turbo run typecheck lint test && pnpm dup && pnpm knip && pnpm deps
$ prettier --check .
Checking formatting...
[warn] .claude/worktrees/agent-a115184c962650495/apps/agent/worker-configuration.d.ts
[warn] .claude/worktrees/agent-a115184c962650495/CODE_OF_CONDUCT.md
[warn] Code style issues found in 422 files. Run Prettier with --write to fix.
[ELIFECYCLE] Command failed with exit code 1.
[ELIFECYCLE] Command failed with exit code 1.
```

Prettier passed when scoped to Git-tracked files. A supplemental run passed Turbo from cache and reported zero clones in `pnpm dup`, then stopped at `pnpm knip` with exit 1:

```text
Unresolved imports (16)
./+types/activity-log.js  apps/web/app/routes/activity-log.tsx:9:28
./+types/activity.js      apps/web/app/routes/activity.tsx:8:28
./+types/billing.js       apps/web/app/routes/billing.tsx:15:28
./+types/connection.js    apps/web/app/routes/connection.tsx:19:28
./+types/connections.js   apps/web/app/routes/connections.tsx:22:28
./+types/guide-figure.js  apps/web/app/routes/guide-figure.tsx:3:28
./+types/guide.js         apps/web/app/routes/guide.tsx:9:28
./+types/guides.js        apps/web/app/routes/guides.tsx:10:28
./+types/instructions.js  apps/web/app/routes/instructions.tsx:13:28
./+types/limits.js        apps/web/app/routes/limits.tsx:15:28
./+types/memory.js        apps/web/app/routes/memory.tsx:16:28
./+types/model.js         apps/web/app/routes/model.tsx:17:28
./+types/new-task.js      apps/web/app/routes/new-task.tsx:11:28
./+types/ready-made.js    apps/web/app/routes/ready-made.tsx:6:28
./+types/schedules.js     apps/web/app/routes/schedules.tsx:17:28
./+types/sitemap.js       apps/web/app/routes/sitemap.ts:5:28
[ELIFECYCLE] Command failed with exit code 1.
```

A forced `pnpm exec turbo run typecheck lint test --force` ran web route type generation and passed all 29 tasks with zero cache hits. After that, `pnpm knip` passed and `pnpm deps` reported no dependency violations (467 modules, 1,774 dependencies). The original `pnpm check` result remains a formatting failure in this checkout.

## What needs a real sign-in

- Complete Carl's OAuth flow for each preset. Verify account and workspace selection, requested and granted scopes, consent, callback, PKCE code exchange, and token refresh or reconnect. For GitLab and Superhuman Docs, confirm registration and token exchange using the authentication method Carl requests.
- Run authenticated `initialize` and page through `tools/list` on each connector. Confirm exact names and annotations for the signed-in account, especially Apollo's conditional organization lookup, Superhuman Docs' URL conversion, and Hex project metadata across roles.
- Smoke-test the approved reads against a test workspace, confirm account and workspace isolation, and verify that Carl asks for approval on write, send, or delete tools.
