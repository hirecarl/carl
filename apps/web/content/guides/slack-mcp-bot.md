# Set up a Slack MCP bot with read-only tools

To ask a Slack bot what changed on a Linear issue, connect **Linear to the bot**. You don't need Slack's own MCP server for this. In Carl, start with `@Carl connect linear private`, choose read-only on Linear's consent screen, and look up a test issue in a DM. Change the issue in Linear and ask again. Seeing the new value is a better check than seeing `active` next to the connection. [Carl's MCP setup](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Linear's MCP setup](https://linear.app/docs/mcp#general)

## Which Slack MCP connection do you need?

Model Context Protocol (MCP) is how a client discovers and calls tools exposed by a server. Start with where you want to ask the question and where the answer should come from. If a teammate asks Carl in Slack for an issue status, Carl is the client and Linear runs the server. If they ask another AI tool to find a Slack message, that outside tool is the client and Slack runs the server. [Carl's connections](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Slack's MCP server overview](https://docs.slack.dev/ai/slack-mcp-server/)

| The job                                                     | What to set up                                                                                                                                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask @Carl in Slack for a Linear issue or an internal report | Connect the external MCP server to Carl. That's the setup below. [Carl's instructions](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp)                                   |
| Ask Slack's built-in Slackbot to use another service        | Use Slackbot's own MCP client and the relevant app connection. Carl isn't part of that setup. [Slackbot's connection guide](https://slack.com/help/articles/52414744085139-Connect-Slackbot-to-other-apps-with-MCP) |
| Search Slack from a separate AI app                         | Connect the app to Slack's MCP server. Start with the [Slack MCP server permission check](/guides/slack-mcp-server). [Slack's server docs](https://docs.slack.dev/ai/slack-mcp-server/)                             |

## 1. Start with a Slack DM and a test workspace

Carl is live as a hosted app. The project publishes its code on GitHub and describes it as open source. Use an approved installation, or follow the [self-hosted Slack AI bot setup](/guides/self-hosted-slack-ai-bot). If you're adding MCP to an existing installation, send Carl a plain DM first and make sure it answers. That gives you a baseline for diagnosing a failed lookup later. [Carl's live site](https://hirecarl.com/) · [Carl's project README](https://github.com/hirecarl/carl#quick-start)

For a self-hosted Worker, set `CARL_AGENT_URL` to the public HTTPS origin of the Worker that runs Carl, not the URL of the MCP server you're connecting. Add `MCP_TOKEN_ENCRYPTION_KEY` as a secret on that same Worker environment. Carl's setup uses `openssl rand -base64 32` to generate the key. Run it in your terminal and put the output in the secret store, not in Slack, the repo, or a screenshot of the setup. Confirm that the Worker receiving the Slack DM is the one you configured, especially if you have separate test and production installs. [Carl's self-host configuration](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp)

Pick a Slack workspace admin or owner to make the connection. For the source, use a Linear workspace containing only fake data if you need to exclude all real data from the pilot. Linear lets you select specific teams when authorizing MCP, but that restriction doesn't hide workspace-level data. A team called **Sandbox** inside a production workspace is not equivalent to a separate test workspace. [Carl's connection roles](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Linear's team-scoping release note](https://linear.app/changelog/2026-12-03-linear-documents#team-scoped-mcp-access)

![Three separate access checks for a Carl lookup: the Linear grant limits source data, Carl's connection setting determines who can call the tool, and the Slack DM or thread determines who sees the reply.](img/slack-mcp-bot/three-access-checks.svg)

Decide what you will let the answer include before you test. For a first lookup, title, status, and a source link are enough. Skip descriptions and comments. A source link lets a colleague verify the answer in Linear, but it doesn't make any quoted text in the Slack reply private. Limiting the output is a useful habit even when the data is fake.

## 2. Connect Linear with a private, read-only grant

1. As the Slack workspace admin or owner, run `@Carl connect linear private`. Carl sends a setup link by DM that expires after 15 minutes. Open it yourself under the account that should own the connection.
2. On Linear's consent screen, verify the workspace and account. Select **read-only** and choose the test team if you're limiting the grant to particular teams. If the screen doesn't offer the scope you need, stop before consenting and check which setup flow you opened.
3. Back in the DM, run `@Carl connections`. Note the connection ID, status, and visibility. Compare the host with the provider you expected. Keep the ID available for troubleshooting, but don't save or forward the setup URL. [Carl's connect and list commands](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Linear's OAuth setup](https://linear.app/docs/mcp#general)

Carl's preset uses Linear's standard `/mcp` endpoint, which defaults to read-write unless the grant is narrowed. Linear also publishes a separate `/mcp/readonly` endpoint for compatible clients. That isn't the URL used by Carl's preset. When you use `connect linear private`, the `private` flag limits who can invoke the connection in Carl. Selecting read-only in Linear is what limits writes at the source. [Carl's Linear preset](https://github.com/hirecarl/carl/blob/main/packages/core/src/mcp/presets.ts#L37-L54) · [Linear's read-only options](https://linear.app/docs/mcp#general)

## 3. Prove the lookup is fresh and the boundary holds

Create a disposable issue in the allowed team. For example, use the title **Export labels**, with status **In Progress**. The steps below use `PILOT-42` as a stand-in. Copy the real ID from your test issue. Put a second issue in another test team the OAuth account can access in Linear but did not grant to MCP. That way, a negative result tests the team selection, not whether the issue exists or the authorizing account can see it at all. [Linear's team-scoping behavior](https://linear.app/docs/mcp#team-scoping)

Send this as a fresh message in your DM with Carl. Don't put the expected status or title in the message.

> @Carl use Linear to look up issue PILOT-42. Return only the title, current status, and issue link. Say if you can't verify them. Don't change the issue.

| Test               | What to do                                                                                                                           | What counts as a pass                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| First lookup       | Ask for the allowed issue by ID and open the returned link.                                                                          | The link opens the exact issue in the test workspace. The title and status match.                                                                                                                                              |
| Freshness          | In Linear, change the issue from **In Progress** to **Done**. Repeat the original prompt in a new top-level DM message.              | Carl returns **Done** with the correct link, without being told the new value.                                                                                                                                                 |
| Team boundary      | From the same Slack account, ask for the issue in the excluded team. Confirm separately that the OAuth account can see it in Linear. | Carl doesn't return the excluded issue's details. The allowed issue still works under the same grant.                                                                                                                          |
| Private connection | Have a second eligible Slack member ask for the allowed test issue from their own DM. Use an account with no equivalent connection.  | The second member can't use the first member's private connection. They don't receive the test issue's details. [Carl's ownership check](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L250-L269) |

![Read-only pilot sequence: retrieve the known issue, change its status in Linear and verify the new result, then test both an excluded team and a different Slack member.](img/slack-mcp-bot/verify-the-pilot.svg)

These are expected outcomes, not results from an actual install. Keep fake issue details out of earlier Slack messages and other connected sources so the bot can't simply repeat them. If a test fails, record the request time, connection ID, and the mismatch. Run the positive control again before trusting an empty answer. If both issues come back empty, you have a broken lookup, not evidence that the excluded team is protected.

Carl sends answers that use private connections by DM. The original prompt remains wherever you sent it. Do the pilot in a DM from the start, and keep sensitive IDs out of channels even after you know that private answers arrive in the right place. [Carl's reply behavior](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp)

## 4. Add a custom MCP server only if the preset doesn't cover the job

Suppose your team has an internal service that publishes a daily warehouse-count report. Give it a test endpoint with a credential that can only read the published test reports. Confirm that the provider offers a public HTTPS Streamable HTTP endpoint and a connection flow Carl supports. Enter the endpoint, not the website's homepage. Carl rejects connection URLs that contain a query string or a fragment, so don't attach credentials to the URL. [Carl's custom connection setup](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Transport implementation](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/client.ts#L115-L120) · [Endpoint checks](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L383-L412)

```text
@Carl connect https://your-server.example/mcp as reports private
```

Replace the example hostname and follow the setup link. Run `@Carl connections` to get its ID. Compare the server's advertised tool names with the owner's docs or implementation. For a hypothetical `get_daily_report` tool, check what it returns and whether reading also creates an export, triggers a refresh, or changes any record. A name starting with `get_` isn't evidence that a call has no side effects.

Salesforce, Zendesk and Microsoft 365 are examples of services where your tenant may need its own OAuth app. In Carl's **Connections** dashboard, choose **Use your own OAuth app** and copy the redirect URL into your provider's app registration. Self-hosted admins can open the same setup from Carl's **Home** tab in Slack. Enter the client ID and any required secret and scopes in the form.

Carl can ask a member to approve a custom tool call. An admin can allow a verified read tool to run without that prompt with `@Carl connection <id> allow <tool>`. Deny a tool that should never be offered with `@Carl connection <id> deny <tool>`. Carl refuses to allow automatic execution for tools marked destructive or missing a usable input schema. Denying a tool in Carl and granting a read-only credential at the server solve different problems. If the service can't enforce read-only access, skip it for this pilot. [Carl's tool policy](https://github.com/hirecarl/carl/blob/main/packages/core/src/tool-policy.ts#L27-L48) · [Carl's allow and deny checks](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L507-L517)

Test with `@Carl use reports to get the warehouse-count summary for 2026-12-08. Return only the report date, count, and source link`. If your fixture has **37** in the requested report and **42** in the newest report, a reply with **42** means the date boundary wasn't honored. Compare the details at the source and verify the result in a DM before allowing more tools.

## Troubleshoot the layer that failed

| Symptom                                             | What to check first                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Carl answers normal DMs but no setup link arrives   | Confirm the caller is a Slack workspace admin or owner. For self-hosting, confirm the public Worker origin and encryption secret in the environment that actually handled the message. [Carl's prerequisites](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp)                                                                                      |
| The setup link expired                              | If the connection is still pending, the private owner or workspace admin, as appropriate, can request a fresh link with `@Carl reconnect <id>`. Look up the ID first. [Carl's reconnect checks](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L323-L347) · [Link issuance](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L524-L547) |
| Linear is active but an issue is missing            | Open it in Linear as the person who authorized the grant. Compare the workspace and team with what that person selected at consent. Run the allowed-issue test before expanding access. [Linear's scope docs](https://linear.app/docs/mcp#team-scoping)                                                                                                                                       |
| A tool asks for approval when you expected a read   | Check whether it is one of Carl's curated preset reads or an allowed custom tool. An approval prompt does not establish that the call is harmless. Check the advertised schema, the source grant, and the tool's documented behavior. [Carl's tool policy](https://github.com/hirecarl/carl/blob/main/packages/core/src/tool-policy.ts#L27-L48)                                               |
| A previously working connection needs authorization | The owner reconnects a private connection. A Slack workspace admin or owner reconnects a workspace connection. Confirm the same workspace and read-only access on the new consent screen. [Carl's reconnect rules](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L330-L347)                                                                                      |

## Decide whether to share it with the workspace

Keep the connection private if the reason for sharing is only that an admin can see more in Linear than everyone else. A workspace connection lets eligible full Slack members use the saved source grant. The lookup uses the connected Linear account, not each requester's Linear account. Also review who can see the Slack destination. Even a narrowly scoped grant can reveal information if its output lands in a thread with a wider audience. [Carl's connection controls](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Carl's access checks](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L602-L618)

Move to a workspace connection only when the data owner agrees that the full eligible Slack audience can use the selected source data. Review the [Slack AI bot permissions checklist](/guides/slack-ai-bot-permissions) and repeat the positive and negative tests with the intended destination and a second eligible member. Typing `connect linear` does not convert an existing private preset into a workspace connection. Carl reports the existing visibility. Use a separate test installation or disconnect the private preset and authorize a workspace grant if the data owner approves. [Carl's existing-connection behavior](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L428-L451)

Agree on what would cause a pause. A wrong link, stale status, or unexpected approval prompt calls for a rerun in DM. An excluded issue appearing in a reply or an answer reaching the wrong audience is a reason to disable the connection and investigate. Keep a short record of the source grant, connection owner, approved audience, and last successful boundary test. Once exact-ID lookups are reliable, a [weekly Linear summary](/guides/linear-slack-summary) is a useful next test because it exercises more than one issue without requiring write access.

For an authorized raw Slack query from your own app, use the [Slack AI API guide](/guides/slack-ai-api); that's a different direction from connecting Linear to Carl.

## FAQ

### Can I switch Linear workspaces just by reconnecting?

Don't count on it. Linear's FAQ says each workspace needs a separate authentication context and reconnecting alone won't switch an existing session. In Carl, reconnecting an active connection reports its current state rather than offering a fresh grant. Use a distinct test setup when you need to validate a different Linear workspace, and verify the test issue's link before relying on the result. [Linear's multiple-workspace FAQ](https://linear.app/docs/mcp#faq) · [Carl's reconnect implementation](https://github.com/hirecarl/carl/blob/main/apps/agent/src/mcp/workspace.ts#L524-L531)

### Do I have to reconnect Linear every 25 days?

Not necessarily. Linear describes a 25-day refresh window that can renew when the client refreshes its credentials. Linear also says a server response of `401 invalid_token` doesn't distinguish expiration from revocation. Check which grant was affected and whether the client can refresh it. If you have to authorize again, rerun the known-issue test and recheck the selected access. [Linear's reconnect FAQ](https://linear.app/docs/mcp#faq)

### How do I pause or remove a connection?

A Slack admin can use `@Carl disable <id>` to pause use. An admin or the owner of a private connection can use `@Carl disconnect <id>` to remove it from Carl. For a permanent shutdown, also check **Authorized applications** in the authorizing account's Linear settings and revoke the relevant grant if it is still listed. Verify the removal on each side and repeat a fresh test prompt. This checks future access, not whether an old Slack reply is still visible. [Carl's connection controls](https://github.com/hirecarl/carl/blob/main/apps/agent/README.md#connect-services-with-mcp) · [Linear's authorized applications settings](https://linear.app/docs/security-and-access#authorized-applications)
