---
"@carl/agent": patch
"@carl/web": patch
---

When a tool connects but Carl can't list its tools, the failure reference now says why, such as `discover:http_403:tools/list` or `discover:timeout`, without the server's own message.
