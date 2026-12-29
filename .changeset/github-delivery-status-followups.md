---
"@carl/agent": patch
"@carl/github": patch
---

Malformed GitHub issue and pull request events no longer update the last event time in self-hosted App Home. Hosted Carl makes fewer database writes when events arrive close together.
