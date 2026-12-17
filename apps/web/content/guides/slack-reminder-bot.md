# Slack reminder bot: use /remind for a nudge, Carl for a scheduled check

If your engineering team needs the same “post your handoff” nudge every Friday, use Slack's built-in `/remind`. If the team needs a report that says which releases actually shipped this week, use a task that reads the source at run time. Try Slackbot Tasks if Slackbot already has the context you need, or Carl for a scheduled check backed by a connection you name. Carl describes its public repository as open source. Its current license permits internal use and restricts competing commercial use, with Apache 2.0 available for each version after 2 years. [Slack reminders](https://slack.com/help/articles/208423427-Set-a-reminder) · [Slackbot Tasks](https://slack.com/help/articles/56644676445715-Automate-recurring-tasks-with-Slackbot) · [Carl's repository](https://github.com/hirecarl/carl) · [Carl's license](https://github.com/hirecarl/carl/blob/main/LICENSE) · [Carl's scheduled task docs](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks)

## Pick the right kind of Slack reminder

The useful distinction is whether you could write next week's entire message today. If yes, stick with a reminder or a scheduled message. If the answer depends on what happens between now and then, define the check and how to verify its result.

![Decision diagram showing when to choose a personal Slack reminder, a one-time scheduled send, a recurring channel reminder or workflow, or a task that checks fresh information](img/slack-reminder-bot/choose-reminder.svg)

| What you need                                                   | Start here                                                                         | Where to check it                                                                                                                                                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A private nudge to answer a specific message                    | **Remind me about this** from the message menu.                                    | **To-dos** for the item and **Activity** for the due notification. [Slack reminder guide](https://slack.com/help/articles/208423427-Set-a-reminder)                                                                             |
| One message you've already written, sent later                  | Use the Slack composer's schedule control.                                         | **Drafts & sent → Scheduled**. [Slack scheduled messages](https://slack.com/help/articles/201457107-Send-schedule-and-draft-messages)                                                                                           |
| The same simple action posted in a channel each Monday          | Use a channel `/remind`.                                                           | Run `/remind list` in the destination channel. [Slack channel reminders](https://slack.com/help/articles/208423427-Set-a-reminder)                                                                                              |
| A recurring channel post that teammates need to manage          | Use the recurring-message template in Workflow Builder and name workflow managers. | Check the trigger, message step and destination in the workflow. [Slack recurring message template](https://slack.com/help/articles/23814859584659-Automations--Schedule-recurring-messages-in-a-channel)                       |
| A new agenda or digest from context available to Slackbot       | If you have access, create a **Slackbot Task** and review the draft.               | Open **Slackbot → Tasks**. [Slackbot Tasks help](https://slack.com/help/articles/56644676445715-Automate-recurring-tasks-with-Slackbot) · [Slack's 2026 launch notes](https://slack.com/blog/news/slack-feature-drop-april2026) |
| A Friday answer from one named source through a Carl connection | Use a Carl schedule and tell it what counts as a verified result.                  | Check `@Carl schedules` and `@Carl schedule runs <id>`. [Carl schedule commands](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks)                                                               |

## Set a personal or recurring channel reminder

For a personal reminder tied to a conversation, use the message's three-dot menu on desktop and select **Remind me about this**. Pick a preset time or choose **Custom**. On mobile, press and hold the message and select **Remind me**. If there's no message to attach, open **To-dos**, create a to-do and choose a reminder time. On desktop you can use **Edit reminder** from the to-do to change it. If an old guide sends you to **Later**, look for **To-dos**. Slack renamed that area in October 2026. [Slack reminder setup](https://slack.com/help/articles/208423427-Set-a-reminder) · [Slack's October 2026 release notes](https://slack.com/help/articles/115004846068-Slack-updates-and-changes)

For a weekly channel reminder, select `/remind` from the composer shortcuts if Slack prompts you. Replace the channel and action with your own, then submit it.

```text
/remind #engineering to post weekend handoff notes every Friday at 4pm
```

Check the channel and time in Slack's confirmation. Use a named day and an explicit time. A reminder for a day with no time defaults to 9am in your time zone unless you've changed the default. Slack can repeat a channel reminder by day, but not every hour, and guests can't create channel reminders. For a distributed team, write down which local clock owns the deadline and have a teammate compare the first post with their own calendar. [Slack reminder cadence and defaults](https://slack.com/help/articles/208423427-Set-a-reminder)

To change “4pm” to “3pm,” run `/remind list` **in the channel that receives the post**. Slack replies with a list visible only to you. Copy the old text, delete that entry and create its replacement. Check the list again for the new entry. A channel reminder and a scheduled send are different records, so don't look for this entry under **Drafts & sent**. [Slack's channel reminder controls](https://slack.com/help/articles/208423427-Set-a-reminder) · [Slack's scheduled-message controls](https://slack.com/help/articles/201457107-Send-schedule-and-draft-messages)

### When to use a native Slack workflow or Slackbot Task

A workflow is useful when a reminder becomes a maintained process. On desktop, open **Agents & tools → Workflows → Templates** and choose **Send a scheduled message**. Edit the schedule first and set its start date, time and frequency. Then edit the message step, select the channel and add the copy. Give it a name and assign a second workflow manager before publishing if someone else needs to own the handoff. For example, include the handoff document and ask people to answer in the thread with the on-call owner, the open issue and the next step. Keep that request with the workflow so someone can update it when the handoff changes. [Slack's recurring message template](https://slack.com/help/articles/23814859584659-Automations--Schedule-recurring-messages-in-a-channel)

For work that needs fresh Slack context, open **Slackbot → Tasks → Add Task → Create with Slackbot** if available. Ask for a Friday agenda from this week's project-channel updates. Name the channel, the time window and the output you expect. Review the draft, including the cadence and any end date, before choosing **Create task**. After the first run, open the updates yourself and check that the agenda included the unresolved decision you expected. If a necessary source isn't available to Slackbot in your workspace, check whether you can connect it or use a tool that already has the access you need. [Slackbot task setup and availability](https://slack.com/help/articles/56644676445715-Automate-recurring-tasks-with-Slackbot) · [Slack's May 2026 feature update](https://slack.com/blog/news/slack-feature-drop-april2026)

## Worked example: check release notes with Carl every Friday

Say engineering's handoff owner spends Friday afternoons looking for new releases of one dependency. Start with one official release-notes page rather than “find anything new about our stack.” Agree that the report covers the 7 days ending at 4pm in the team's chosen time zone. Report the version, release date and direct link for each match. Ask for at most 3 entries and use the newest first. If the team later decides it needs every release, expand the report deliberately rather than treating a capped list as complete.

### 1. Connect the source and try one read

If you self-host Carl, set `CARL_AGENT_URL` to the Worker's public HTTPS origin and add `MCP_TOKEN_ENCRYPTION_KEY` as a Worker secret in that same environment before connecting Tavily. A Slack workspace admin or owner can then run `@Carl connect tavily` and follow the setup link Carl sends by DM. Put the key in that setup flow, not in the channel. To schedule a channel result, use a workspace-accessible connection. A private connection's scheduled output stays in its owner's DM with Carl. A schedule uses at most 1 connection, so name Tavily in the request. Tavily calls consume credits on the connected provider account separately from Carl's estimate. [Carl MCP setup](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Carl schedule connection rules](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#mcp-connections) · [Tavily billing and usage limits](https://help.tavily.com/articles/8298987937-billing-credits-usage-limits)

For a first read, replace the example URL and time zone with the actual source and reporting clock. Pick a known historical week so you can check Carl's interpretation against a release you have already verified.

```text
@Carl Use Tavily to check <official release notes URL>.
Cover releases after November 27, 2026 at 4pm through December 4, 2026
at 4pm in America/New_York. List up to 3, newest first, with their versions,
release dates and links. If a date or the page cannot be verified, say
"Check incomplete." Reply here once. Do not schedule anything.
```

Treat these as sample outputs, not live results. The example dependency and version are fictional.

| What happened                                                                        | What a useful post says                                                                                                   |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| The official page lists a release in the window.                                     | **Update found.** Demo library 2.4.1, December 2, 2026. Link directly to the release and show the checked window.         |
| You can verify that the notes contain no release in the window.                      | **No matching release.** Show the checked window and link to the notes so someone can confirm.                            |
| The page wouldn't load, the date is unclear, or the result is only a search snippet. | **Check incomplete.** Say what could not be verified and link to the intended source. Do not count this as an empty week. |

Open the URLs in the dry run. A search result dated December 2 is not necessarily a release dated December 2. If an official page gives only a calendar date and it lands on a boundary day, ask Carl to flag it instead of guessing when it shipped. Write down that boundary rule so two people reviewing the post reach the same conclusion.

### 2. Confirm the schedule in the right place

Post a new top-level message in the destination channel if you want Carl to create a fresh thread each time. If you request the schedule as a reply, Carl puts the results in that existing thread. For a first rehearsal, a suitable test conversation is easier to inspect than a busy team channel. Use the same connection scope and thread arrangement that the real job will use. [Carl's routing and approval rules](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#approval-and-destination)

```text
@Carl Every Friday at 4pm, use Tavily to check <official release notes URL>.
Cover releases in the 7 days ending at Friday 4pm America/New_York.
Post the checked window and up to 3 versions, newest first, with
official dates and links. If the source can't be verified, report
"Check incomplete" and say why. Do not treat a search snippet as proof.
```

For a limited run, add an end date before the comma, as in `Every Friday at 4pm until Jan 31, use Tavily to check <official release notes URL>.` Carl stops after the last Friday on or before that date in your Slack time zone.

Replace the example time zone and use the preview to verify the **actual scheduled time**. The zone in your prompt describes the reporting window. Carl schedules from the creator's Slack profile zone, or UTC if a valid zone isn't available. If those don't agree, cancel and correct the request or the creator's profile before proceeding. Check the destination, next run, named connection and estimated cost. Only the requester can reply `confirm` or `cancel` in the original thread, and the draft expires after 30 minutes. [Carl's schedule preview and time zone rules](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#approval-and-destination)

### 3. Check both the test and the timer

Confirming this recurring task runs a read-capable test in the setup thread, billed like a normal run. That result is useful for checking the output, but it does not prove that the Friday timer fired or that a result reached the final destination. Use `@Carl schedule runs <id>` to check the run time, trigger, outcome, cost and thread link. Don't use `schedule run` near the scheduled delivery unless you actually want an extra post. It creates a separate run and leaves the timer in place. [Carl's tests and history](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks) · [Carl's manual-run behavior](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#storage-and-timers)

![Carl verification diagram showing a live read, the confirmation test in its setup thread, and the later timer run checked against history and the actual Slack reply](img/slack-reminder-bot/verify-delivery.svg)

After the scheduled time, open the destination and check the generated reply under the **Scheduled task** header, or in the existing thread for a reply-based schedule. The header alone isn't proof of a result. Compare the reply with the official page, confirm the date window and check that only 1 generated result landed for that occurrence. Keep the older handoff reminder until someone verifies the replacement. [Carl's scheduled delivery and run history](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks) · [Carl's post and reply behavior](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#approval-and-destination)

## Troubleshoot a missing or wrong Slack reminder

| Symptom                                                     | First check                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The reminder landed at 9am instead of the expected hour.    | Look for a missing time in the Slack command. Check the default reminder time and the time zone used for the reminder. [Slack reminder defaults](https://slack.com/help/articles/208423427-Set-a-reminder)                                                                                                                                                                                                                                                      |
| You can't find the recurring channel reminder to delete it. | Run `/remind list` where it posts. If it was created in Workflow Builder, check the workflow instead. [Slack reminders](https://slack.com/help/articles/208423427-Set-a-reminder) · [Slack workflow setup](https://slack.com/help/articles/23814859584659-Automations--Schedule-recurring-messages-in-a-channel)                                                                                                                                                |
| Carl's test worked, but nothing arrived on Friday.          | Check the schedule's next run, its history and the creator's DMs. A lost connection can pause the task before any channel post. Reconnect and resume after checking access. A spend limit can also pause it. [Carl connection failures](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#mcp-connections) · [Carl spending limits](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#delivery-and-billing) |
| 2 Carl results appeared, or one landed in the wrong thread. | Compare run triggers before deleting anything. A test and timer, or a manual run and timer, are separate. Check whether the original request started a thread or replied to one. [Carl run history](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks) · [Carl destination rules](https://github.com/hirecarl/carl/blob/main/docs/adr/0025-scheduled-tasks.md#approval-and-destination)                                           |

## Before you replace an existing reminder

- Name the person responsible for maintaining the reminder. For a Carl schedule, note the creator, connection and schedule ID. Charges count toward the creator's limits even when an admin runs it. [Carl schedule ownership](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks)
- Decide what the post should do on a quiet week and what it should say when a source is unavailable. Those are different outcomes.
- Get the destination reviewed. Check that the team can see the channel and that all readers can see any material you intend to post.
- Keep the old reminder until the new timer has fired once and someone has checked the actual reply. If your real goal is tracking who responded, agree on where to collect replies and who follows up. A posted reminder alone doesn't tell you who finished the handoff.

If you need to report which issues moved rather than remind someone to check, test a [Linear Slack summary](/guides/linear-slack-summary). For a daily check-in, use the [async standup workflow](/guides/async-standup-in-slack). If you need structured answers rather than a message, build a [Workflow Builder form](/guides/slack-workflow-builder-form).

Use [Slackbot custom responses](/guides/slackbot-custom-responses) only when a fixed phrase and a fixed answer are sufficient.

## FAQ

### Where can I see my Slack reminders?

Open **To-dos** for personal reminders and check **Activity** for due notifications. Use `/remind list` in the destination channel to see channel reminders you can delete. Use **Drafts & sent → Scheduled** only for scheduled messages. [Slack reminder controls](https://slack.com/help/articles/208423427-Set-a-reminder) · [Slack scheduled messages](https://slack.com/help/articles/201457107-Send-schedule-and-draft-messages)

### Can I make a Slack channel reminder repeat every hour?

Not with Slack's channel `/remind`. It can repeat by day, not in hourly increments. If you need a tighter cadence, look at the frequencies allowed by your Workflow Builder schedule trigger before setting anything up. [Slack reminder recurrence](https://slack.com/help/articles/208423427-Set-a-reminder) · [Slack workflow triggers](https://slack.com/help/articles/17542172840595-Build-a-workflow--Create-a-workflow-in-Slack/)

### Can I edit or stop a recurring channel reminder?

Run `/remind list` in the receiving channel and delete the reminder you want to stop. If you're changing the text or time, create the replacement after deleting the old entry. Slack doesn't edit channel reminders in place. [Slack channel reminder management](https://slack.com/help/articles/208423427-Set-a-reminder)

### Can I make a scheduled Slack message repeat?

Use the **Send a scheduled message** workflow template to repeat a full message in a channel. The schedule control in the regular message composer sends 1 copy at a chosen time. If all you need is the same short instruction each week, a channel `/remind` is simpler. [Slack recurring message template](https://slack.com/help/articles/23814859584659-Automations--Schedule-recurring-messages-in-a-channel) · [Slack scheduled messages](https://slack.com/help/articles/201457107-Send-schedule-and-draft-messages) · [Slack reminders](https://slack.com/help/articles/208423427-Set-a-reminder)
