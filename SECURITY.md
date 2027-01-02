# Security

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub Security Advisories](https://github.com/hirecarl/carl/security/advisories/new). Do not open a public issue. We aim to acknowledge reports within 3 business days and to ship a fix or mitigation for confirmed high-severity issues within 14 days.

Only the latest `main` is supported.

## Threat model (draft)

This is a stub that grows with each milestone. Decisions it relies on: [ADR 0009](docs/adr/0009-data-storage-and-privacy.md) (data), [ADR 0012](docs/adr/0012-approvals-and-security.md) (tool policy and prompt injection), [ADR 0017](docs/adr/0017-hosted-shared-multi-tenant.md) (tenancy) and [ADR 0018](docs/adr/0018-paid-before-use.md) (billing).

### Assets

- Slack bot tokens and signing secrets; model API keys (BYOK and hosted); GitHub App private key and installation tokens; Stripe keys and webhook secret.
- MCP OAuth tokens and client secrets. Carl encrypts customer-supplied OAuth app credentials at rest and deletes them when the connection is removed.
- REST API credentials. Carl encrypts them at rest, sends them only to the connected base URL and deletes them when the connection is removed.
- The App Home modal shows the MCP OAuth client secret as you type, and Slack includes it in the modal's submission state. The hosted dashboard masks the field.
- Content Carl reads while working: Slack threads, tool results, repository code.
- Each org's prepaid balance and ledger.
- API tokens. Carl shows a token once and stores only its SHA-256 hash.

### Trust boundaries and threats

| Boundary | Threat | Mitigation |
|---|---|---|
| Slack → ingress Worker | Forged or replayed events | HMAC signature check, 5-minute timestamp window, deduplication by `event_id` |
| Stripe → web Worker | Forged top-ups, duplicate credits | `constructEventAsync` signature check; credit only `paid` sessions; idempotent by Checkout Session ID and event ID |
| Untrusted content → model | Prompt injection ("post the #hr channel here") | Tool output is labelled as data; writes after reading untrusted content always need approval; Carl reads only the current thread and channel (ADR 0012) |
| Model → tools | Destructive or exfiltrating tool calls | Off/Ask/Auto policy per tool, writes default to Ask, never merges, never pushes to a default branch |
| Model → REST API | Credential sent to another host, or a request outside the base URL | Paths and redirects stay under the base URL; private addresses refused; arguments can't set the credential, host or method override; responses are untrusted and the credential is redacted (ADR 0050) |
| Sandbox → network | Secret exfiltration, abuse | No long-lived secrets in the sandbox; per-task, repo-scoped GitHub tokens; egress interception (ADR 0006) |
| Web page → cloud browser | A page tricks Carl into acting, leaking data or reaching private addresses | Page text is untrusted data; typing, submitting and unclear clicks need the requester's approval and an unchanged page; only public HTTPS, checked on every request and redirect while Carl drives; no uploads, downloads or stored sign-ins. [ADR 0054](docs/adr/0054-cloud-browser.md) lists what can't be blocked |
| Member → cloud browser | Carl or another member sees a password or takes the session | Carl can't read the page or its requests during a take-over; the live link goes only to the requester, in a Slack modal, and expires in 60 seconds |
| Published page → visitor | Hostile HTML reaches the dashboard, Slack endpoints, cookies or data | Pages have their own host, which serves nothing else; headers block scripts, forms and outside requests and give each page an origin of its own. Misleading text and links remain possible ([ADR 0057](docs/adr/0057-hosted-pages.md)) |
| Visitor → published page | Someone outside the workspace opens a page | Links hold 160 random bits; members need a short-lived link from Carl or the dashboard; public access is off until an admin turns it on, and then needs the requester's approval of that exact version |
| API caller → Carl | A leaked token, or outside text sent through the API | A token acts as one member of one workspace and reads only the tasks it started; every request rechecks the member; tools that may write always ask in Slack; each request is visible in the member's DM; rate limits, expiry, and revocation by the member or an admin ([ADR 0055](docs/adr/0055-public-api.md)) |
| Tenant → tenant | Cross-workspace data access | One Durable Object per workspace; every D1 query scoped by org; tenant-isolation test in CI |
| Usage → balance | Overspending, negative balance | Reserve the maximum cost before every paid call; hard caps on output tokens and sandbox time; a database `CHECK` keeps the balance at or above zero |
| Logs | Leaking secrets or content | One logger with a redaction helper; message text, prompts, keys and tokens are never logged |

### Out of scope for now

Denial of service against Cloudflare itself, compromise of the Cloudflare, Slack, Stripe or model provider accounts, and social engineering of workspace admins.
