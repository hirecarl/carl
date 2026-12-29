# 0047: Workspace and personal skills

- Status: Proposed
- Date: 2026-12-29
- Deciders: Maintainers
- Builds on: [0028](0028-tools-at-scale.md), [0040](0040-workspace-audit-trail.md), [0046](0046-outside-runs-cannot-write-notes.md)

## Context
Teams want Carl to do a repeated job the same way each time. Workspace instructions reach every request, so they are too small and too broad for that. A skill is a named set of instructions for one kind of task, kept in the `SKILL.md` format other agents use.

A skill is also a way to steer Carl later, for other people. Someone who gets text into a workspace skill gets their words followed in everyone's tasks.

## Decision
Carl keeps skills in the workspace's Durable Object and loads one only when a task needs it.

**Kinds.** Admins create, change and delete workspace skills, which everyone can use. A member's workspace skill is a proposal until an admin approves it. A personal skill is visible to its owner only.

**Loading.** The model gets names and the first 160 characters of each description. `use_skill` loads the instructions, or one extra file. The workspace list is part of the cached system prompt and changes only when a skill does. The personal list goes in a later message, so members share the cached prefix. `skill run <name>` loads the skill before the model starts, so it never depends on the model's choice. The tools stay in the byte budget of ADR 0028. To make room, tool definitions no longer include the `$schema` line, which providers ignore.

**Limits.**

| What | Limit | Why |
|---|---|---|
| One file | 32 KB | A file is read whole and stays in the conversation, about 8,000 tokens in each later step |
| Extra files | 20 | Enough for templates and examples |
| One skill | 256 KB | It is one JSON row, and Durable Object SQLite allows 2 MB per row |
| Skills | 40 in a workspace, 20 per member | Keeps the list sent with every request near 2,000 tokens |
| Saved from chat | 12,000 characters | The approval card shows all of it |
| Proposals | 5 per member, 20 per workspace, 30 days | Keeps the review list readable |

Viktor allows 80 files, 1 MB each and 5 MB in total. That size needs object storage and reading files in parts, and no skill we want to support needs it.

**Trust.** A skill is trusted as far as its author, and gives its author nothing new.

- Every rule on who may read or change a skill is in one class, which chat commands, model tools and the dashboard all use. The member always comes from Slack or the signed-in session, never from the model.
- `change_skill` always asks. The card shows the exact text. The card and the review pages make hidden characters visible. Only the person who asked can decide on a personal skill, and its card goes to their direct messages.
- If the task had read text from tools, web pages, files or other people, the card says so, and a proposal carries the same warning to the admin.
- Scheduled runs can use skills but have no tool that changes one, however they start.
- A proposal can't be edited. A new version replaces it under a new ID, so an admin approves the text they read.
- A skill is instructions only. Header fields such as `allowed-tools` are ignored, and tool access, approvals and spend limits are checked in code as before.

**Privacy.** The audit trail records who added, changed, deleted, proposed, approved or rejected a workspace skill, and its name. It never records the text or anything about personal skills. In a channel, Carl offers a personal skill only when its owner names it. Uninstalling Carl deletes every skill and proposal.

**Schedules.** A run can use workspace skills and its creator's personal ones, as they are when it runs.

**Starter library.** Nine skills ship in the repository. Adding one makes a copy the workspace can change. This replaces a marketplace for now.

## Consequences
Teams can write down how a job is done and reuse it. Admins have one place to review what others propose.

- An admin's approval is the main defence for a workspace skill. An admin who approves without reading can still let a harmful one in.
- Using a personal skill in a channel shows its effect there, and Carl may quote it.
- Changing a workspace skill's name or description changes the cached prompt, so the next request in each thread pays one cache write.
- Extra files can be added only in the hosted dashboard. Self-hosted workspaces can save the instructions from chat.
- Coding tasks don't use skills yet.

## Alternatives considered
- Put all skill text in the prompt: every request would pay for skills it doesn't use.
- Store skills in R2: it allows larger files, but adds a service to set up and a second place to isolate tenants and delete data.
- Let scheduled runs save skills for approval later: an outside sender could fill the review list and hide a planted instruction in it.
- Let admins read personal skills: members would have no private place for how they work.
- A public marketplace: other people's instructions need review and trust rules that we don't have yet.
