---
"@carl/agent": patch
"@carl/slack": patch
"@carl/web": patch
---

Carl stops waiting for a Slack request after 30 seconds, so a request that Slack never answers can no longer hold up a reply.
