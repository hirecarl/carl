---
"@carl/agent": patch
---

If a worker stops before finishing a Slack request, Carl can pick it up when the queue retries. If the run already finished, Carl skips the retry to avoid posting a second reply.
