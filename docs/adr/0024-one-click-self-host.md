# 0024: One-click self-hosting with a coding add-on

- Status: Proposed
- Date: 2026-12-04
- Deciders: Maintainers
- Amends: [0006](0006-code-sandbox.md), [0016](0016-carl-mode-composition-roots.md), [0023](0023-coding-pilot-tool-loop-and-github.md)

## Context
The base self-host Worker needs Slack and model credentials, Durable Objects, and two queues. Coding adds a private GitHub App and the Workers Paid sandbox. The Deploy to Cloudflare button clones the repository and builds it with Workers Builds. A subdirectory deployment requires a self-contained directory. `apps/agent` imports sibling `workspace:*` packages.

## Decision
Use the root Wrangler config for the Deploy button and production CLI deploys. Add the coding sandbox to the same Worker through the agent's `sandbox` environment.

- The button reads the root `wrangler.jsonc`, runs the root `deploy` script, and prompts for secrets from `.dev.vars.example`. Descriptions come from the root `package.json`.
- Cloudflare lists KV, D1, R2, Hyperdrive, Vectorize, Secrets Store, Durable Objects, Workers AI, and Queues for automatic provisioning. Containers are outside that list. Carl binds both queues as producers so the button can provision `carl-jobs-dlq` as well as `carl-jobs`. The base Worker uses queues and Durable Objects. It has no D1 or container binding.
- The `sandbox` environment adds the `CodeSandbox` binding. Base and sandbox deploys share the same SQLite migrations so the Worker can switch between them. `pnpm deploy:sandbox` reads the root Worker name and checks that the sandbox queues match the root queues. Set that command in Workers Builds to keep the sandbox on later deploys.
- The agent serves `/setup` in self-host mode. It supplies the Slack manifest with the deployment's HTTPS URLs and starts GitHub's App manifest flow. The GitHub callback requires the state from a signed, one-hour cookie and exchanges the code for app credentials. The Worker encrypts only the three settings needed for coding in ten-minute cookies scoped to `/github`. The download clears those cookies. All cookies are Secure and HttpOnly, with separate keys derived from the Slack signing secret for state and credentials. The flow uses no server-side storage. Self-host redacts query strings in logs and traces because the callback URL contains the temporary code.
- Self-host uses one Slack workspace with a fixed `selfhost` org ID. Carl trusts every installation of the configured private GitHub App. It verifies repository access before issuing a read token and checks again before minting a write token. Carl publishes a new branch through the Git Data API and opens the pull request automatically. Default-branch writes and merges are blocked.

On 2026-12-31, we added a status card to `/setup` to help self-hosters diagnose missing replies. The card lists missing or invalid setting names and shows whether the Slack token and model key work. It also shows roughly how long ago the last signed Slack event arrived. Anyone can open the page, so it omits credential values, workspace details, exact event times, and provider errors. The Worker shares one check at a time and caches the result for a minute per isolate to limit calls from public requests. Cold isolates run their own checks.

**2026-12-31.** Carl sends a welcome DM when the configured `CARL_ADMIN_USER_ID` first opens Carl in Slack. If unset, the first workspace admin or owner to open Carl gets the DM. The WorkspaceAgent checks for any stored usage or setup record before sending. The append-only ledger still shows older runs after activity history expires, and the other checks cover workspaces that finished setup before making a model call. An upgraded install with no such records gets the welcome on its first eligible open. The welcome marker stays in SQLite across reinstalls. Carl clears it if nothing was posted or Slack rejects the send, and keeps it if delivery is uncertain. A configured member who is not a Slack admin gets the message without the setup controls, which only admins can use.

## Consequences
- The free Worker can handle Slack without the sandbox. Coding adds Workers Paid and a Docker build. The self-host workspace and member spend caps still apply to model usage and sandbox time.
- Any member of the workspace can request a PR on a repository covered by the GitHub App. Slack Connect guests can also mention Carl in shared channels. Install the app only on repositories where you want Carl to open PRs.
- Making the GitHub App public would let other accounts install it. Carl would treat those installations as in scope, so the app must stay private.
- The Deploy button and containers on Cloudflare still need live verification. Local dry runs check the Wrangler configs and bundles.

## Alternatives considered
- Publish a separate deploy repository. The root config lets Workers Builds resolve the workspace packages from this checkout.
- Write the secrets using a Cloudflare API token. This requires the operator to create and share a token that can change Worker settings. A download lets them use their existing Cloudflare session.

## Sources
- [Cloudflare Deploy buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
- [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- [GitHub App manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
