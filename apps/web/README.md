# Run the hosted control plane locally

Use Node 22.22 or newer. Install the workspace dependencies from the repository root. Copy [`.dev.vars.example`](.dev.vars.example) to `.dev.vars` in this directory. Use a Slack development app created from the [agent manifest](../agent/slack-manifest.json) and a Stripe test environment.

1. Open two terminals and start a tunnel for each Worker.

   ```sh
   cloudflared tunnel --url http://localhost:5173
   cloudflared tunnel --url http://localhost:8787
   ```

   Set `BETTER_AUTH_URL` to the web tunnel's HTTPS origin. In **Basic Information**, copy the Slack app's Client ID and Client Secret. In **OAuth & Permissions → Redirect URLs**, add both URLs on the **web** tunnel.

   - `https://<web-tunnel-host>/api/auth/callback/slack` for Sign in with Slack. Better Auth requests `openid`, `profile` and `email`.
   - `https://<web-tunnel-host>/slack/oauth/callback` for Add to Slack. Keep the bot scopes from the manifest.

   Point **Event Subscriptions** and **Interactivity & Shortcuts** to the **agent** tunnel using the [agent setup](../agent/README.md). Give the hosted agent the Slack app's signing secret and a key for its configured model provider. Leave `SLACK_BOT_TOKEN` unset so the agent uses the token from Add to Slack. If a tunnel hostname changes, update the corresponding Slack URLs.

2. Set `STRIPE_SECRET_KEY` to your test secret key. With the Stripe CLI signed into the same test environment, start the listener and copy the printed signing secret to `STRIPE_WEBHOOK_SECRET`.

   ```sh
   stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,payment_intent.succeeded,payment_intent.payment_failed,charge.refunded,charge.dispute.created,charge.dispute.closed,invoice.paid,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted --forward-to http://localhost:5173/webhooks/stripe
   ```

   A deployed endpoint (`https://hirecarl.com/webhooks/stripe`) must subscribe to the same eleven events. Without `invoice.paid` and the three `customer.subscription.*` events, the plan never grants its monthly credits and its status goes stale. Without `payment_intent.succeeded` and `payment_intent.payment_failed`, auto top-up credits wait for the 10-minute reconcile and failed cards are noticed late. Without `charge.refunded` and `charge.dispute.created`, refunds and disputes never take credits back; without `charge.dispute.closed`, a won dispute never gives the plan back.

   To sell the plan, create a $39 monthly Price in the same test environment and set `STRIPE_PLAN_PRICE_ID` to its ID (`price_...`). The code never creates Stripe objects.

   The plan can run on its own Stripe account. Set `STRIPE_PLAN_SECRET_KEY` and `STRIPE_PLAN_WEBHOOK_SECRET` (both or neither) and the plan (subscription Checkout, invoices, subscription events, plan refunds and disputes, the Customer portal, `STRIPE_PLAN_PRICE_ID`, `STRIPE_PLAN_PORTAL_CONFIG_ID`) lives on that account, with its webhook at `/webhooks/stripe-plan`. `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` then serve credits only (packs, auto top-up, their refunds and disputes) at `/webhooks/stripe`. Each endpoint ignores the other's events. The credits endpoint needs `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `charge.dispute.created`; the plan endpoint needs `invoice.paid`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `checkout.session.completed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`. An organization then has a customer on each account (`orgs.stripe_customer_id` for credits, `orgs.plan_stripe_customer_id` for the plan).

   Generate `BETTER_AUTH_SECRET` and `SLACK_TOKEN_ENCRYPTION_KEY` separately with `openssl rand -base64 32`. Set the same Slack token key and `CARL_FEE_BPS` (hosted production uses `2000`, a 20% fee) in both Workers.

3. Apply the D1 migrations from the repo root, then start each Worker in its own terminal. Set `<web-tunnel-host>` to the hostname without `https://`.

   ```sh
   pnpm --filter @carl/web db:migrate:local
   __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=<web-tunnel-host> pnpm --filter @carl/web dev
   pnpm --filter @carl/agent dev:hosted
   ```

   Both Workers must bind the same database ID. Vite's `persistState.path` and Wrangler's `--persist-to` both take `../../.wrangler/state` relative to their app directories and add `v3`. They share the D1 files under the repo root's `.wrangler/state/v3/d1`. The `dev:hosted` script comes from the agent's hosted-mode implementation.

Open the web tunnel URL, sign in with Slack, buy a test credit pack and choose **Add to Slack**. The balance updates after Stripe delivers the signed webhook.

## Visitor country behind the edge

In production a public edge Worker (not part of this repository) forwards to this Worker, so Cloudflare reports its own egress here, not the visitor. The edge sends the visitor country and IP in `X-Visitor-Country` and `X-Visitor-IP` with `X-Edge-Secret`, and drops any copies a visitor sends. This Worker believes them only when `X-Edge-Secret` equals its `EDGE_SHARED_SECRET`, and otherwise falls back to Cloudflare's own country. The UAE block and its `checkout_attempts` proof depend on this. Only a known `AE` IP country or `AE` billing country is refused; a visitor whose country is unknown (missing, `XX` or `T1`) can check out, and `checkout_attempts` records the country as null.

Set the same random value as a secret on this Worker and on the edge Worker, which must send the headers above (generate it with `openssl rand -base64 32`; leave it unset locally):

```sh
pnpm --filter @carl/web exec wrangler secret put EDGE_SHARED_SECRET
```

## GitHub App setup

Register a GitHub App with read and write access to Contents and Pull requests, and read access to Issues and Metadata. Set the setup URL to `<web>/github/setup`, enable **Redirect on update**, and set the callback URL to `<web>/github/callback`.

For GitHub event schedules, enable the app webhook at `<agent>/github/webhook` and subscribe to **Issues** and **Pull requests**. Set the same webhook secret in GitHub and as `GITHUB_WEBHOOK_SECRET` on the agent Worker. [Agent setup](../agent/README.md#github-app-setup)

Grant the app read access to the organization-level Members permission so Carl can verify that the person linking it is a GitHub organization owner.

Set `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` from the app's settings. Convert the downloaded key to PKCS#8 and set `GITHUB_APP_PRIVATE_KEY` in both Workers.

```sh
openssl pkcs8 -topk8 -nocrypt -in github-app.pem -out github-app-pkcs8.pem
```

Sign in as an org owner or admin and choose **Install GitHub App** from the dashboard. After GitHub sends you back to Carl, authorize access so Carl can verify the installation.

Mention Carl in Slack with a GitHub repository or issue URL. Carl opens the pull request and posts the link and test result in the thread.

## Deploy hosted Carl

The committed Wrangler configs hold placeholders. Hosted deploys read the account, Worker name, D1 database and extra vars from `.hosted/hosted.json`, which is gitignored. Copy [`.hosted.example.json`](../../.hosted.example.json) to start one. From the repository root:

```sh
pnpm deploy:hosted agent
pnpm deploy:hosted web
```

Set `web.agentService` to the deployed agent Worker's name to enable workspace settings in the dashboard. Deploy the agent before the web Worker so `ConnectionsApi` exposes the dashboard methods. The dashboard points people to Slack when the binding is missing or unavailable. Billing and usage still work.

Open `/app` for setup and workspace activity. Manage the plan, credits, and auto top-up at `/app/billing`. Workspace settings use the same data and Slack permissions as Carl's App Home.

Each command writes `wrangler.hosted.jsonc` next to the app's config, applies pending D1 migrations, then uploads and deploys a new version. Add `--dry-run` to check the bindings without deploying. Set secrets with `wrangler secret put` against the hosted Worker name.

The agent's coding jobs use their own queue. Create it once before the first deploy that includes it: `npx wrangler queues create carl-hosted-coding-jobs && npx wrangler queues create carl-hosted-coding-jobs-dlq`.

**Pause hosted Carl** (new tasks get a "paused, nothing was charged" note, running tasks finish, learning stops): `echo 1 | npx wrangler secret put CARL_PAUSED --name <agent Worker name>`; resume with `npx wrangler secret delete CARL_PAUSED --name <agent Worker name>`.

## Launch integrations

- **Feedback.** Register `hirecarl` with the shared collector for both public hosts, with automatic deploy and proactive invites off. Set the hosted web Worker's `FB_ORIGIN` to the collector origin. The tag is off without that binding, and the browser only calls Carl's own `/_fb/*` routes. After deployment, run the shared `scripts/live-check.mjs` for both hosts without `--submit`.
- **Cloudflare Web Analytics.** Use either Cloudflare's auto-injection or a manual `CF_WEB_ANALYTICS_TOKEN` binding, never both. If the front Worker does not inject the snippet, switch to manual mode and use the public RUM site token. Check both hosts and confirm that the browser's CSP allows the beacon response.
- **Google Analytics 4.** Off unless the Worker has `GA4_MEASUREMENT_ID`. Hosted deploys take it from the repository variable of the same name; nothing is committed, so self-hosted copies load no Google script. The page tag sends page views. Three conversions come only from the server, once each: `sign_up` when a Slack sign-in creates the user, `add_to_slack` once a workspace link is stored, and `purchase` (USD value, transaction ID) after a webhook-verified credit pack, auto top-up or paid plan invoice. They need the Worker secret `GA4_API_SECRET` (a Measurement Protocol API secret from the GA4 web stream) and are skipped without it. Mark the three as key events in GA4.
- **Checkout region.** The app requires billing country ahead of both credit pack and plan Checkout. Known AE IP, declared billing country or Stripe customer address is refused before a Checkout Session. A different address entered inside Stripe-hosted Checkout is not visible until after session creation. The existing webhook refusal/refund remains a backstop, not a pre-session guarantee for that later address. Saved-card auto top-up checks billing country again before retrying an unconfirmed charge. Neither path uses the card's issuing country.

## Guides

The SEO guides at `/guides` and `/guides/<slug>` are bundled from [`content/guides/`](content/guides): one Markdown file per guide, its figures in `img/<slug>/`, its share card in `og/<slug>.png` and `manifest.json` (title tag, meta description, cluster, related guides, FAQ, release day 1-7). `build/guides/plugin.ts` renders the Markdown to HTML at build time, so pages need no client script.

- **Figures.** SVG figures are served by the Worker at `/guides/<slug>/img/<file>` and gated by the same date. Share cards are static assets.
- **Release schedule.** Guide day N goes live at 00:00 UTC on `GUIDES_LAUNCH_DAY` + (N - 1), set in [`app/guides/schedule.ts`](app/guides/schedule.ts). The Worker serves a guide, and lists it in the hub, footer and sitemap, only from that date; earlier, its URL returns 404. One deploy covers the whole schedule.
- **Sync the drafts.** `pnpm --filter @carl/web guides:sync -- --from <drafts folder>` copies `<slug>.md`, `img/<slug>/*` and `manifest.json` into `content/guides/`, renders the 1200x630 share cards and keeps each guide's `updated` date unless its content changed. Without a `manifest.json` it builds one from the shortlist and the drafts' front matter. It fails if a guide still says "pre-release", "beta" or "FSL".
- **Preview a later day locally.** Set `GUIDES_PREVIEW_DATE=2026-12-20` in `.dev.vars`. It only applies on `localhost`.
