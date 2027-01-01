# 0056: Helpers inside one task, and jobs that run for days

- Status: Proposed
- Date: 2027-01-01
- Deciders: Maintainers
- Builds on: [0012](0012-approvals-and-security.md), [0018](0018-paid-before-use.md), [0034](0034-schedule-test-runs-notes-history-webhooks.md), [0052](0052-short-intervals-and-watches.md), [0055](0055-public-api.md), [0058](0058-access-levels-and-who-may-use-carl.md)

## Context

Two kinds of request don't fit one answer in one thread. Some are wide: "compare these five accounts" needs the same reading several times, one after the other. Some are long: "get a price from all ten suppliers" takes days, with waiting in between. A schedule repeats the same task, but it has no goal, no plan and no end that depends on results.

## Decision: helpers

Carl gets one more tool, `run_helpers`. It takes one to three briefs, works on them at the same time and returns each answer.

- **A helper only reads.** It gets its own brief and the tools to find and call connected services. Calls that would need approval are refused. It has no browser, no Carl commands, no Slack history and no helpers of its own.
- **Limits:** 3 at once and 6 per task, and for each helper 5 steps, 6 tool calls and 90 seconds. Time is also kept back for the task's own answer.
- **Cost:** each helper reserves and settles every step like the task does, for the same member and under the same task ID. So spend limits hold, and the receipt shows the full total. Carl checks that the first steps fit the budget together before any helper starts.
- **Stop** ends the task and all its helpers, and settles what they used.
- **Outside content:** as soon as a helper reads outside content, the whole task counts as having read it. Later writes then ask, and Always allow doesn't apply, as in [0012](0012-approvals-and-security.md).
- **Failures:** a helper that fails returns a short reason in place of its answer. The others go on.

The tool is offered only when the task has connected tools to read with.

## Decision: jobs

A job is a goal with a finish condition, a plan, a check-in rhythm, an end date and a spending cap. Carl drafts all of them from the member's request and posts the draft in the thread. Nothing runs until that member replies `confirm`. The first check-in then starts at once.

### A job is a schedule with a little more state

There is no second scheduler. A job is a row in `schedules` with a `job` column.

| Shared with schedules | Only for jobs |
|---|---|
| Drafts and `confirm`, timers, run records, retries and cleanup | Finish condition, plan with a status for each step |
| Notes, end date, connections, run history and receipts | Spending cap |
| Checks of the owner, their access and the connections | Open question and its answer |
| Approvals by direct message | Waiting for an approval, and check-ins without progress |

A check-in is a normal metered task as the owner, with the same approvals. It starts from the goal, the plan, the notes and the owner's last answer, and not from earlier messages. The plan and notes may hold outside text, so a check-in treats them as untrusted. The tool `update_job` saves the new state. It can change only its own job.

One run record exists for each job and time, so a timer that fires twice or a message that is delivered twice starts one check-in.

### Waiting

- **Approval:** a request from a check-in stays open for 7 days, not 24 hours. No other check-in starts meanwhile. After the decision the same check-in goes on. If the job was ended first, Carl doesn't run the approved call.
- **Question:** a check-in can ask the owner one question. Check-ins stop until the owner replies in the job's thread. No mention is needed. **The owner's next message in that thread counts as the answer, whatever it says**, unless it is a command. This is simple and predictable, but an unrelated remark is also taken as the answer. Messages from other members never are.

### When a job stops

Carl always says why, in the thread or by direct message.

| Reason | Result |
|---|---|
| A check-in reports that the goal is met | Ended |
| The end date has passed. It is 30 days away if the member gave none | Ended |
| The next step would pass the cap, or another spend limit | Paused |
| 5 check-ins in a row changed no step of the plan | Paused |
| The owner left Slack or may no longer use Carl, or a connection or model is gone | Paused |
| The owner or an admin ends or pauses it | Ended or paused |

A check-in counts as one without progress when it starts, so a check-in that was killed counts too. A new step status, an answer or a completed approval starts the count again.

### The cap

The workspace's ledger checks the cap each time a step reserves money: what the job has settled, plus what it holds, plus the new step. Steps at the same time can't pass it together. The member's and the workspace's own limits still apply.

**When the workspace uses its own AI key, Carl doesn't charge for the model, so those costs can't count toward the cap.** The draft tells the member this. The end date and the limit on check-ins without progress still apply.

### Control

In Slack: `jobs`, `job <id>`, `job pause|resume|end <id>`, and `job <id>` with `cap`, `until`, `goal:` or `rhythm:`. Members can also ask in their own words; Carl then asks for approval before it ends or changes a job. Only the owner can change a job. The owner or an admin can pause, resume and end it. A member can have 3 open jobs and a workspace 10. Check-ins are at least an hour apart.

The dashboard's Schedules page lists jobs with the word "Job" in front of the rhythm. A page with the plan is left for later. Jobs can't be handed over, followed or started by a webhook.

## API requests

Tasks from the public API ([0055](0055-public-api.md)) get neither. Nobody is in the thread to confirm a job or answer its questions, and a leaked token should not be able to start work that spends for weeks. Helpers would let one request spend faster. Both can be turned on later.

## Rolling back

An older version reads a job as a schedule without a timer, and doesn't know the callback its timers use. So it starts nothing. After rolling forward, the hourly cleanup sets the timers again.

## Alternatives

- **Keep the full transcript between check-ins.** It grows with every day, costs more each time and hides what the job knows. A plan and 2,000 characters of notes can be read by the member.
- **Cloudflare Workflows for jobs.** It would bring its own timers, retries and waiting, next to the ones schedules already use, and two places that must each get the same rules right.
- **Helpers that can write.** Several approval cards from parallel helpers would be hard to judge, so only the task itself asks.

## Consequences

- Carl decides whether the goal is met. The cap and the end date hold even when he is wrong.
- Changing the status of a step counts as progress, so a job can keep itself going without real results until its cap or end date.
- A job's thread gets one message for each check-in.
