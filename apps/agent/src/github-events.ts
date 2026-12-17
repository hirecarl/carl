import { githubScheduleEvent, githubScheduleRepo, scheduleWebhookBodyLimit } from "@carl/core";
import { z } from "zod";

const labelName = z.string().min(1).max(100);
const label = z.object({ name: labelName });
const issueFields = z.object({
  number: z.int().positive(),
  title: z.string().transform((text) => text.slice(0, 256)),
  body: z
    .string()
    .nullable()
    .transform((text) => text?.slice(0, 4_000) ?? null),
  labels: z.array(label),
  user: z.object({ login: z.string().min(1).max(100) }),
  html_url: z
    .url({ protocol: /^https$/, hostname: /^github\.com$/, normalize: true })
    .pipe(z.string().max(512)),
});
const envelope = z.object({
  installation: z.object({ id: z.int().positive() }),
  repository: z.object({ full_name: githubScheduleRepo }),
});
const issueOpened = envelope.extend({ action: z.literal("opened"), issue: issueFields });
const issueLabeled = issueOpened.extend({ action: z.literal("labeled"), label });
const prOpened = envelope.extend({ action: z.literal("opened"), pull_request: issueFields });
const issues = z.discriminatedUnion("action", [issueOpened, issueLabeled]);

export const githubDeliveryId = z.uuid().transform((value) => value.toLowerCase());
export const githubEvent = z.object({
  repo: githubScheduleRepo,
  event: githubScheduleEvent,
  number: z.int().positive(),
  title: z.string().max(256),
  body: z.string().max(4_000).nullable(),
  labels: z.array(labelName),
  author: z.string().min(1).max(100),
  html_url: z.string().max(512),
  addedLabel: labelName.optional(),
});

type GitHubEvent = z.infer<typeof githubEvent>;

export function readGitHubEvent(type: string | undefined, payload: unknown) {
  const schema = type === "issues" ? issues : type === "pull_request" ? prOpened : undefined;
  const parsed = schema?.safeParse(payload);
  if (!parsed?.success) return;
  const data = parsed.data;
  const item = "issue" in data ? data.issue : data.pull_request;
  const addedLabel = "label" in data ? data.label.name : undefined;
  const event: GitHubEvent = {
    repo: data.repository.full_name,
    event:
      "pull_request" in data
        ? "pr_opened"
        : data.action === "labeled"
          ? "issue_labeled"
          : "issue_opened",
    number: item.number,
    title: item.title,
    body: item.body,
    labels: item.labels.map(({ name }) => name),
    author: item.user.login,
    html_url: item.html_url,
    addedLabel,
  };
  return { installationId: data.installation.id, event };
}

export function githubRunPayload({ body, labels, addedLabel, ...event }: GitHubEvent) {
  const summary = { ...event, labels: labels.slice(0, 20) };
  // Keep the newly added label visible even when the issue already has many labels.
  if (addedLabel && !summary.labels.includes(addedLabel)) summary.labels.unshift(addedLabel);
  const payload = JSON.stringify({ ...summary, body });
  if (payload.length <= scheduleWebhookBodyLimit || body === null) return payload;
  const budget = scheduleWebhookBodyLimit - JSON.stringify({ ...summary, body: "" }).length;
  // A single input code unit takes at most six characters when JSON-escaped.
  return JSON.stringify({ ...summary, body: body.slice(0, Math.floor(budget / 6)) });
}
