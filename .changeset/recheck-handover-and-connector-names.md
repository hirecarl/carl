---
"@carl/agent": patch
"@carl/core": patch
"@carl/slack": patch
---

Carl checks that the recipient can still access the destination channel before sending a schedule handover. If access is gone, Carl closes the offer and tells the sender.

You can connect a preset even if an older custom connection has the same name. When only one of those connections is active, Carl uses it. If Carl asks you to choose, use the ID shown by `connections`. You can still use unrelated connections in the same task. Domain aliases such as `make.com` now match that site and its subdomains.
