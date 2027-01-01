# 0044: Read Slack attachments in member tasks

- Status: Proposed
- Date: 2026-12-23
- Deciders: Ikem
- Builds on: [0005](0005-chat-platform-adapters.md), [0012](0012-approvals-and-security.md), [0018](0018-paid-before-use.md), [0031](0031-analysis-sandbox.md)

## Decision

Carl can open attachments from the Slack thread that started the task. The model receives bounded attachment metadata as untrusted data. It can request text, CSV, TSV, PDF or XLSX sections through `read_file`, or pass a thread file ID to `run_python`. File posts stay out of channel learning and message triggers.

Carl calls `files.info` with the workspace's bot token. Downloads use HTTPS on `files.slack.com` and stop at redirects or 5 MiB. Each task can open up to eight files, downloads each one once, and keeps them in memory only until it ends. A Python run takes up to 5 MiB of Slack files. PDFs and XLSX files are parsed in the offline analysis sandbox within its existing spend, memory and time limits. XLSX parsing also limits ZIP expansion and worksheet reads.

Carl can send up to four images from the latest thread message with images to a model that accepts image input. Images are limited to 3 MB and 4,096 pixels per side; larger ones, and types such as HEIC, use the thumbnail Slack makes. Each image reserves a fixed token allowance. Models that Carl does not know to accept images get a note instead. Approval pauses omit image data and direct attachment and Python tool outputs.

## Rollout

Add `files:read` to the bot grant. Existing installations need an admin to reinstall Carl after the updated grant is available. Self-hosters add the scope under Slack's OAuth & Permissions settings before reinstalling. [ADR 0005](0005-chat-platform-adapters.md) flags the scope for enhanced Slack Marketplace review.

Hosted: add `files:read` to the Slack app before deploying. New installs request every scope in `BOT_SCOPES`, and Slack rejects one the app does not have.

## Consequences

- Any thread with a file counts as untrusted (ADR 0012), so writes in it ask for approval, also after an "Always allow".
- File contents are not stored during an approval pause. Afterwards Carl opens documents again when he needs them, and images are attached again.
- HTML files are refused, because Slack's sign-in page looks the same. Audio, video, Word and PowerPoint files are not supported yet.

## Alternatives considered

- Parsing PDF and Excel files in the Worker: works without the sandbox, but runs hostile files next to tokens and tenant data.
- Sending PDFs to the model as files: support and price differ per provider, and the reservation can't be bounded.
