---
"@carl/core": patch
"@carl/agent": patch
---

Apollo connects again: Carl registers its own OAuth client with Apollo, whose token endpoint refused Carl's client metadata document. A failed sign-in now shows the provider's OAuth error code, such as `authorization:invalid_client`.
