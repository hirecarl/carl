---
"@carl/agent": patch
---

Carl checks for active Slack schedules before queuing messages for triggers. Resuming a schedule skips messages sent during the pause. If a message hits the hourly limit, a retry won't start that run.
