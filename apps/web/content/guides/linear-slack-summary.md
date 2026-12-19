# How to post a weekly Linear summary in Slack

A useful Linear summary tells the team what closed last week, what is moving now, and where someone needs to step in. Include issue links so the team can check the details. Call the first section **Completed in Linear**, unless you can independently verify that the work reached production. Done is not proof of deployment.

If you already use Linear's Slack integration and want a standing weekly post, start with Linear Automations. If someone asks for a brief in the middle of a Slack discussion, Carl can answer using an authorized, read-only Linear connection. Test before posting unattended. [Linear Automations](https://linear.app/docs/automations#summarize-weekly-accomplishments) · [Carl's MCP connection guide](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp)

## Pick the kind of summary you need

| What the reader needs                                             | Where to start                                                                                                                                                                                                                |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A weekly issue digest in a standing Slack channel                 | Use Linear Automations with a weekly trigger and the shared Slack connector for an internal public channel. [Linear Automations](https://linear.app/docs/automations#use-slack-with-automations)                              |
| A read-only answer about Linear issues in an ongoing Slack thread | Ask Carl in the thread with an approved workspace connection. Use a DM if the connection is private. [Carl's MCP connection guide](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) |
| A lead's judgment on schedule or risk                             | Share a Linear project update. Leads can edit agent-assisted drafts before publishing. [Linear project updates](https://linear.app/docs/initiative-and-project-updates)                                                       |
| A recap of what people said                                       | Summarize the Slack conversation. Check Linear separately for issue changes. [Slack conversation summaries](https://slack.com/help/articles/25076892548883-Guide-to-AI-features-in-Slack)                                     |

An event notification and a weekly digest can coexist. Keep immediate alerts for changes that warrant immediate attention. Give blocked launch work its own line in the digest. For incoming reports, issue filing, and thread sync, use the [Linear Slack integration guide](/guides/linear-slack-integration).

## Define the counts before choosing a tool

Pick 1 Linear team or project and 1 audience. Use the exact project name or a project link, not an abbreviation that could refer to a second project. Write down which team statuses count as complete and active. Linear offers separate filters for project, status, relations, and completed date, so you can check each part of the digest against an issue list rather than reconstruct it from notifications. [Linear filters](https://linear.app/docs/filters#quick-search-filters)

Use a reporting window with both endpoints and a time zone. A Monday brief can count work completed from the previous Monday at 00:00 up to, but not including, this Monday at 00:00 in `America/New_York`. The post might go out at 09:00. If an issue closes at 08:15 Monday, it goes into next week's completed count. Open work is a snapshot at the time the report actually runs, so it can include a blocker that surfaced at 08:30. Print both the reporting window and the snapshot time at the top so readers can tell the difference.

![Timeline showing a previous Monday to current Monday completion window that ends at midnight, followed by a 9 am post whose open-work snapshot includes a new 8:30 am blocker.](img/linear-slack-summary/completion-window.svg)

Give each issue at most 1 row. Count an issue as completed only if you can verify the completion date and it is still complete at the snapshot. Put open issues that have an explicit blocked status or label, or a verified open blocking dependency, under **Blocked**. Use **In progress** for the remaining active issues. A stale ticket is not a blocker by default. Keep canceled and duplicate issues out of completed work, and keep backlog out of active work. These are reporting rules, so adapt them only if the team agrees what the replacement means.

Decide how to report incomplete coverage. **None found** means the relevant data was available and no issues matched. **Not verified** means the issue list, history, completion date, or dependency status couldn't be checked. Never turn the second result into a zero. The same distinction applies to ownership. **Unassigned** and **assignee not visible** give a Slack reader different next steps.

## Try one read-only Carl reply

With Carl installed, a Slack workspace admin or owner can run `@Carl connect linear`, then open the authorization link Carl sends by DM within 15 minutes. On Linear's consent screen, check the workspace, choose **read-only**, and select only the team or teams needed for the report. Linear's team scope limits team data, but workspace-level data can still be available. If only you should use the authorization, add `private` to the command. Carl returns answers that use a private connection by DM. A workspace connection is available to full workspace members, so check the scope even if your first request is in an internal channel. [Carl's Linear preset](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Linear MCP team scoping](https://linear.app/docs/mcp#team-scoping)

If you [self-host Carl](/guides/self-hosted-slack-ai-bot), configure the agent Worker's public HTTPS origin as `CARL_AGENT_URL` and set `MCP_TOKEN_ENCRYPTION_KEY` as a Worker secret in the same environment before connecting Linear. The project is live and open source. [Carl setup](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Carl](https://hirecarl.com/)

Start with a known issue ID and ask for its current status and link. Then check another issue from the same project that a different team member owns. If the answers diverge from Linear, resolve the workspace, project, or team scope before you ask for a total. A Slack channel membership check is separate from the authorization check. Someone who cannot open a Linear link can still read any issue details copied into a Slack message they can see.

Try this in an internal thread with a workspace connection, or in your Carl DM with a private one. Replace the example project and dates with your own.

```text
@Carl use Linear to summarize the Payments project for Nov 30 at
00:00 up to but not including Dec 7 at 00:00, 2026, America/New_York.
Show the window and the open-issue snapshot time.

Completed in Linear: currently complete with a verified completion
in the window. Exclude canceled, duplicate, and reopened issues.
Don't infer deployment.
Blocked: open, with a blocked marker or verified open dependency.
Omit dependency details this audience cannot see.
In progress: other currently active issues. Don't repeat blockers.

Include IDs, issue links, and visible assignees. Put decisions first.
Mark unavailable evidence. Omit customer details. Don't edit Linear.
```

## Check the reply against a sample week

Use this fictional Payments week to score the report format. The reporting window starts Nov 30, 2026 at 00:00 and ends Dec 7 at 00:00 in `America/New_York`. The open-work snapshot is Dec 7 at 09:00. Assume the issues and named dependency in this example are safe for the pilot audience to see.

| Issue    | What the source shows                                                                   | What the digest should say                                    |
| -------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `PAY-31` | Replay guard completed exactly at the Nov 30 start. No deploy record.                   | **Completed in Linear.** No deployment claim.                 |
| `PAY-32` | Gateway retry is active and blocks on open `PLAT-8`.                                    | **Blocked.** List `PAY-32` once with assignee and dependency. |
| `PAY-33` | Receipt copy completed Nov 27. The label changed Dec 3.                                 | Exclude. The recent edit isn't a completion.                  |
| `PAY-34` | Decline logging is active. Its former blocker is closed and there is no blocked marker. | **In progress.** Omit the old blocker.                        |
| `PAY-35` | Refund notice completed exactly at the Dec 7 cutoff.                                    | Exclude from this week. Count it next week if still complete. |
| `PAY-36` | Webhook cleanup closed Dec 2 and reopened Dec 4. It's active at the snapshot.           | **In progress.** Don't also count it as completed.            |
| `PAY-37` | A duplicate closed Dec 3.                                                               | Exclude. It doesn't represent additional completed work.      |
| `PAY-38` | Statement export looks Done, but no completion date could be checked.                   | **Not verified.** Don't count it as completed.                |

Expect 1 verified completion, 1 blocked issue, and 2 other active issues. `PLAT-8` explains a blocker without inflating the Payments issue count. A reader should be able to open `PAY-32` and see where to follow up. If the dependency belongs to a team whose data you cannot share, retain the blocker only when independently verified and omit the restricted detail. If the relation is known but its status cannot be checked, say so without claiming it is still open.

![Fictional Payments issues routed to one confirmed completion, one blocker with an open platform dependency, two active issues, and the excluded or unverified group.](img/linear-slack-summary/payments-fixture.svg)

For the first real week, run the Completed date filter in Linear for the project, spot-check the boundary issues, then compare the open list and its blocker relations. Open the links as someone in the intended audience. Put a short decision first if it helps, such as asking the owning team for a dependency ETA. Keep an unverified suggestion separate from an assignment already recorded in Linear. [Linear filters](https://linear.app/docs/filters)

## Make the Slack post easy to act on

Lead with the decision, then show the evidence. In the example, use “Can Platform give Payments an ETA for the gateway retry dependency?” rather than “1 blocker detected.” The first line tells the reader who needs to respond and why the report exists. If there is no decision this week, state that instead of manufacturing an ask. Keep the 3 section counts near the top. Under each heading, use 1 line per issue with its link, a short description, and the assignee or the reason ownership is unknown.

If the project closes 30 issues in a week, cap the Slack list rather than silently dropping items. You might show the 5 most relevant completions, say “Showing 5 of 30 verified completions,” and link to the filtered Linear view for the rest. Don't cap the blocker list until someone has agreed which blockers can be deferred. For leadership, show a decision and a small set of issue links instead of an engineering inventory. Give the team the full report where they can follow up.

Choose one place for corrections. If someone spots a wrong count, ask them to reply with the issue link and what changed. Label a correction explicitly so the original post doesn't become the only version someone sees. Fix the source issue separately if it's wrong, then recheck the revised entry against the same cutoff before changing the count.

## Set up the recurring post

### Use Linear Automations for a standing channel digest

1. Check that the feature is enabled under **Settings → Features → Automations**. A Linear admin also needs to enable **Linear Agent** and **Allow Automations access** for the connected Slack workspace under **Settings → Integrations → Slack → workspace → Automations**. The person adding Slack must link their account and be a full member of that Slack workspace. [Linear setup](https://linear.app/docs/automations#setup) · [Slack connector requirements](https://linear.app/docs/automations#use-slack-with-automations)
2. Open **Automations → New automation** and use the weekly accomplishments example or start from your instructions. Check the weekly trigger, first run, and time zone. New manually configured schedules use the device's detected time zone. If you need a different one, specify it when asking Linear Agent to create or update the automation. In the draft, select **Slack** from the connector menu and verify the workspace and your destination. This uses the shared Linear Slack integration. Start with an internal channel that is public within the workspace. If you need a private channel, verify that your connector can post there on a schedule before relying on it. Linear documents private-trigger access separately. [Linear setup and schedule FAQ](https://linear.app/docs/automations)
3. Under **Capabilities & access**, review team scope and leave unused web and code access off. Tell the automation to post only the digest and never change or comment on an issue. Those instructions describe behavior, not an OAuth read-only grant. Use a dry run to check the proposed result before posting publicly, then send the first live run to an internal pilot channel. Confirm the right message appeared and inspect **Run history** for actions you didn't expect. [Linear capabilities](https://linear.app/docs/automations#capabilities-and-access) · [Linear dry-run announcement](https://linear.app/changelog/2026-12-03-linear-documents#automation-dry-runs) · [Linear run history](https://linear.app/docs/automations#review-an-automation%27s-runs)

### Schedule the Carl reply after the one-off test passes

Start a new message in the approved channel, or a Carl DM for a private connection. Reuse the reporting rules from your one-off test. [Carl schedule implementation](https://github.com/hirecarl/carl/blob/main/apps/agent/src/schedule-commands.ts) · [Carl scheduled tasks](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks)

```text
@Carl every Monday at 9 am, use linear to post a Payments summary.
Count verified completions from last Monday at 00:00 up to but not
including this Monday at 00:00 in America/New_York. Omit reopened,
canceled, and duplicate issues. Show blockers, then other active work.
Include links and assignees. Omit restricted details. Don't edit Linear.
```

For a temporary digest, start with `@Carl every Monday at 9 am until Jan 31, use linear to post a Payments summary.` Carl uses your Slack time zone for the end date and shows it in the preview.

To pick a model for the digest, use `@Carl every Monday at 9 am with claude-opus-5-5, use linear to post a Payments summary.` The model must be available in your workspace.

Check the preview for the Linear connection, destination, next run and cost estimate. Carl uses your Slack profile time zone or UTC to schedule delivery. The report can still use a different time zone. Leave sensitive details out of the prompt. Destination members and workspace admins and owners can see part of it in the schedule list. If the preview is correct, reply `confirm` in the same thread within 30 minutes. Carl runs a charged test with reads and no external writes. Check the result with `@Carl schedule runs <id>`. [Carl schedule implementation](https://github.com/hirecarl/carl/blob/main/apps/agent/src/schedule-commands.ts) · [Carl scheduled tasks](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks)

## Roll out slowly enough to catch a bad count

| Symptom                                 | Check first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A familiar issue is missing             | Query that ID on its own. Check the authorized Linear workspace and teams, then its current project and status. Reconnect Carl if authorization expired. [Carl connection commands](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp)                                                                                                                                                                                                                      |
| Completed is too high                   | Compare completion dates, not update dates. Check the cutoff, reopened issues, duplicate closures, and items outside the intended project. [Linear date filters](https://linear.app/docs/filters#calendar-day-filters)                                                                                                                                                                                                                                                                              |
| Nothing showed up in Slack              | Check the run history, then the Slack workspace, connector, destination, and spend or credit limits. If Linear's shared connector can't use a public channel and automatic joining is off, check that Linear has joined it. [Linear Automation FAQ](https://linear.app/docs/automations#faq) · [Slack connector limits](https://linear.app/docs/automations#slack-access-and-limitations) · [Carl scheduled tasks](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks) |
| A private detail slipped into the draft | Stop before distributing it. Narrow the source authorization, reduce the fields exposed, and check destination membership. Changing the prompt alone doesn't narrow the connection. [Linear MCP scopes](https://linear.app/docs/mcp#team-scoping) · [Carl connection scopes](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp)                                                                                                                             |

Have the same owner check every completed or blocked row from the first 2 runs and verify the audience. Treat a wrong audience or unsupported completion as a failure. If you need to stop delivery, the Carl schedule creator or a workspace admin or owner can use `@Carl schedule pause <id>`. In Linear, disable the automation from the workspace or team automations view. [Carl scheduled tasks](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks) · [Linear Automation FAQ](https://linear.app/docs/automations#faq)

Once the manual digest is correct, review the [scheduled reminder and reporting guide](/guides/slack-reminder-bot). To check the underlying tool and identity, follow the [Carl MCP connection setup](/guides/slack-mcp-bot).

## FAQ

### Can I ask Linear itself for a summary in Slack?

Yes. `@Linear` can answer questions about workspace data when Linear Agent for Slack is set up. Name the Linear project and ask for issue links, dates, and blocker evidence. Asking it to summarize a Slack conversation is a different request. Linear says channel summaries don't include most thread replies, so ask in the thread when those replies are the material you need. [Linear Agent for Slack](https://linear.app/docs/slack#linear-agent-for-slack)

### Is a project update reminder a scheduled issue digest?

No. A project update reminder nudges the lead of an active project to write an update. A weekly digest runs against a defined issue window. Use the reminder if you need the lead's judgment about delivery risk. Use the digest if you need a checkable list of completed and blocked issues. [Linear update reminders](https://linear.app/docs/initiative-and-project-updates#initiative-and-project-update-reminders) · [Linear weekly accomplishments](https://linear.app/docs/automations#summarize-weekly-accomplishments)

### Can I run the weekly digest manually before its scheduled date?

Yes. Linear has **Run now** for enabled automations with a scheduled trigger. Use a dry run or a pilot channel first if the regular destination isn't ready. Carl runs a test when a recurring task is confirmed, and the creator or a workspace admin or owner can later use `@Carl schedule run <id>` to trigger another run. [Linear Automation FAQ](https://linear.app/docs/automations#faq) · [Carl scheduled tasks](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#scheduled-tasks)
