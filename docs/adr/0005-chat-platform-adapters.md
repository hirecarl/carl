# 0005: Platform-agnostic core with a thin Slack adapter; Teams in v0.2

- Status: Proposed; amended by [0020](0020-proven-libraries.md) (Slack client and Agents APIs)
- Date: 2026-12-02

## Context
- **Slack.**
  - The recommended path is the "Agents" app feature (`assistant:write`) and the streaming APIs (`chat.startStream`, `chat.appendStream`, `chat.stopStream`).
  - A stream lives at most 10 minutes and holds at most 12,000 characters.
  - Bolt JS is not officially supported on Workers. `slack-edge` is a community MIT alternative.
  - Socket Mode is not allowed in the Marketplace.
  - Requesting `*:history` or `files:read` scopes triggers enhanced Marketplace review.
- **Teams.**
  - The Bot Framework SDK is archived. Its successors are the Microsoft 365 Agents SDK and the Teams SDK, both targeting Node.
  - New Azure bot registrations must be single-tenant. Whether one single-tenant registration can serve other companies' tenants is not yet verified.

## Decision
- `core/` speaks a small `ChatPlatform` interface: receive a message, post or stream a reply, set status, upload a file, render an approval, resolve a user.
- **Slack adapter v0.1**: our own thin client on `fetch`.
  - HMAC signature verification and OAuth v2 multi-workspace install.
  - Events API over HTTP.
  - Interactivity for buttons, and the App Home tab.
  - Streaming replies via `chat.*Stream`. Long tasks fall back to `chat.update` after 10 minutes.
  - Scopes: `app_mentions:read`, `chat:write`, `assistant:write`, `im:history`, `channels:history`, `groups:history`, `files:read`, `files:write`, `users:read`. We accept enhanced review because reading the thread is required.
- **Teams adapter v0.2**: we validate Bot Connector JWTs and fetch tokens with WebCrypto on Workers, with no SDK. **Before building**, we spike the single-tenant question.

## Consequences
- No dependency on unofficial Slack frameworks. The adapter is small (about 600 lines) and fully under test.
- Adding Discord, Google Chat or email later means writing one adapter.
- Risk: Teams tenancy could force a different hosting model for Teams. That is contained to v0.2.

## Alternatives considered
- `slack-edge/slack-cloudflare-workers`: faster to start, but a single-maintainer dependency on our core surface.
- Bolt JS on Node: does not run on Workers.
