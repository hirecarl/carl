# 0019: A hosted-only web control plane, with Better Auth and React Router

- Status: Proposed; partly superseded by [0039](0039-web-dashboard.md) (hosted settings in the dashboard)
- Date: 2026-12-02
- Deciders: Maintainers
- Supersedes: [0013](0013-settings-in-app-home.md) in part (the "no web dashboard" rule)

## Context
Paid-before-use sign-up (ADR 0018) needs pages Slack cannot host: Stripe Checkout, a return page, and a place to link a Slack install to a paying org. Card payments must never happen inside Slack. Everything else ADR 0013 decided still holds: settings live in Slack App Home.

## Decision
`apps/web` is a hosted-only control plane. It handles **only**:
- sign-up and sign-in
- billing: buying credit packs, top-ups, the saved card for auto top-up
- linking a Slack install to an org
- a read-only usage page

Settings (keys, model, integrations, policies, caps, memory, schedules) stay in Slack App Home. Self-hosters never deploy `apps/web`.

### Auth: Better Auth
- Better Auth 1.7, with the **Slack social provider**, which uses Sign in with Slack (OpenID Connect, scopes `openid`, `profile`, `email`), and the **organization plugin** (tables `organization`, `member`, `invitation`). We never hand-roll auth.
- Storage: D1 through Drizzle, with `@better-auth/drizzle-adapter` (`provider: "sqlite"`). Auth tables live in `packages/db` beside the billing tables.
- Workers specifics from the Better Auth Cloudflare guide: `nodejs_compat`; build the auth instance per request around the D1 binding; read the client IP from `cf-connecting-ip`.
- `@better-auth/stripe` is subscription-oriented and does not model prepaid credits. We do not use it. Checkout and the credit webhook are ours, in `packages/billing` (ADR 0018).

### Framework: React Router v8, framework mode
- React Router 8 (`react-router` 8.5) with `@cloudflare/vite-plugin` 1.x. Cloudflare's framework guide scaffolds exactly this combination, and the upgrade from v7 is documented as non-breaking.
- Server code (auth handler, Stripe webhook, Checkout creation) is mounted through Hono in the same Worker, so the routing style matches `apps/agent`.
- Caveat: SPA mode is not supported with the Cloudflare Vite plugin. We use server rendering, which suits a sign-up flow anyway.

## Consequences
- One more deployable for hosted, with an auth surface to secure. Better Auth carries the session, CSRF and OAuth state handling.
- The Slack OAuth app gets two redirect URLs: Sign in with Slack (`/api/auth/callback/slack`) and Add to Slack.
- No UI is built in milestone 1. The Worker exists with only the Stripe webhook route.

## Alternatives considered
- TanStack Start: stable, with an official Cloudflare guide and type-safe server functions. It lost on maturity and ecosystem for a small, mostly static control plane.
- Hand-rolled Slack OAuth with signed cookies: less code at first, and exactly the kind of code we should not own.
- Payments inside Slack: not allowed, and a poor experience.

## Sources
- https://www.better-auth.com/docs/authentication/slack
- https://www.better-auth.com/docs/plugins/organization
- https://www.better-auth.com/docs/adapters/drizzle
- https://better-auth.com/docs/guides/cloudflare
- https://www.better-auth.com/docs/plugins/stripe
- https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/
- https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/
