# Slack data and channel knowledge

Carl learns from recent and new messages in the public channels an admin picks, and in public channels someone invites him to, after the workspace authorizes learning. Disable learning with `CARL_CHANNEL_LEARNING=false` on the agent. Carl still uses the current Slack conversation to answer when you ask him for help.

For channel learning, Carl sends short batches of public messages to the configured model provider. He deletes each batch after processing and expires any unprocessed text after 24 hours. He keeps short facts, channel summaries, and links to the original Slack messages. Members can check those links because model-generated notes can be wrong. Tag Carl with `knowledge` in a public channel to see recent facts, and with `forget <ID>` to remove a fact from recall.

Carl uses Slack data to provide these features to the workspace that authorized them. Carl does not train models on Slack data. Self-hosters choose their provider and deployment region. Hosted operators must disclose the provider, retention, and data residency of the route they deploy and use a route with no training or retention of Slack prompts.

When a member asks for an image or spoken audio, Carl sends the prompt, the image being changed, or the text to read to Google or OpenAI, chosen by the keys configured: images go to Google (`gemini-nano-banana-2.1`) or OpenAI (`gpt-image-2.6-flare`), and text to be spoken goes to Google (`gemini-3.8-flash-lite-tts`). This can be a different provider from the one that answers chat. The provider's own terms and retention apply. Carl keeps the images he generated in a thread for up to 7 days, at most 10 per thread, so they can be edited, then deletes them, also after an uninstall.

Carl deletes channel knowledge when Slack reports an uninstall or bot token revocation. Hosted Carl deletes the rest of the workspace's data 12 hours later, unless the same organization installs him again first. Billing records keep usage and charge metadata.

Carl keeps a 30-day list of when and where each member asked him for something, without the message text, and deletes the list on uninstall.

Carl checks Slack replies and reactions on scheduled posts and keeps only the IDs and timestamps needed for those checks.

For a job, Carl stores the goal, the plan, short notes, and any question and answer, so the next check-in can go on. They show only in the conversation the job runs in, or to its owner in a direct message with Carl. Carl deletes them on uninstall.

Carl stores the skills that members save, and sends a skill's text to the configured model provider when a task uses it. A personal skill is visible only to the member who saved it, and workspace admins can't read it in Carl. Carl deletes proposals nobody approves after 30 days, and all skills and proposals on uninstall.

When Carl uses a website for a member, the page loads in a temporary browser at Cloudflare. Carl sends page text to the configured model provider and posts screenshots in the thread when asked. While the member has control, Carl can't read the page, so passwords and codes they type go only to Cloudflare's browser and the site. Afterwards, what Carl reads from a signed-in page can appear in the conversation. Carl keeps no recording, and cookies and sign-ins are gone when the browser closes, after at most 20 minutes. An approval request holds what Carl would type into a page, like other approval requests.

When a member asks for a web page, Carl stores its text, images and last 5 versions, plus any older version still shared. Full members of the workspace can open it, or only its owner when it came from a private conversation or connection. Anyone with the link can open it only after the member approves that version in Slack, and can then copy it or pass the link on. Carl deletes a page 90 days after its last update, when its owner or an admin deletes it, and on uninstall.

When a task starts through the API, Carl keeps the request text until the task starts, and the answer for 24 hours after the task's last change so the app can fetch it. The start of the request and the answer are also in the member's direct messages with Carl in Slack. For each API token, Carl keeps its name, owner, dates and a hash, never the token. He deletes tokens and API tasks on uninstall.

Carl keeps up to 1,000 approval decisions and settings changes per workspace for up to 90 days. Each entry records who acted, when, what changed, and a Slack thread link for approvals when available. For a workspace skill, that is its name and what was done. The log excludes personal skills, messages, instructions, prompts, tool arguments, and credentials. Carl clears these entries on uninstall. Workspace admins can view them alongside recent settled charges and organization credit top-ups in the hosted dashboard.

Workspace admins can download that log as a CSV file of up to 10,000 rows. Carl records each download in the log.

Workspace admins can delete everything Carl stores about their workspace: on the dashboard's Delete data page, or for self-hosted Carl by sending `delete workspace data` in Slack. Deletion starts 24 hours after an admin types the workspace name, and any admin can cancel it until then. It removes settings, connections and their sign-ins, schedules, skills, memories, channel knowledge, logs and each thread's working memory, and on hosted Carl the Slack installation. Carl keeps billing records, sign-in accounts and organization credits, and one timestamp so that old events can't bring data back. Messages and files in Slack stay. Cloudflare's database backups expire within 30 days, and queued jobs within 14. Sign-ins at connected services are deleted in Carl but not revoked at the service. To reach every thread, Carl keeps a list of thread IDs. [ADR 0060](docs/adr/0060-delete-workspace-data.md) has the full list.
