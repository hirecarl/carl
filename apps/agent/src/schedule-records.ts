import {
  clockScheduleRule,
  connectionId,
  memberId,
  modelSpec,
  orgId,
  scheduleAction,
  scheduleConnectionIds,
  schedulePrompt,
  scheduleNotesLimit,
  scheduleRule,
  scheduleWebhookBodyLimit,
  scheduleZone,
  workspaceId,
} from "@carl/core";
import { z } from "zod";
import { githubDeliveryId, githubEvent } from "./github-events.js";
import { jobDraft, jobState } from "./job-records.js";

const channel = z.string().min(1);
const timestamp = z.string().min(1);
const scheduleId = z.string().regex(/^[a-z2-7]{6}$/);
const scheduleScope = z.object({ workspaceId, orgId: orgId.optional() });
export const scheduleFollower = scheduleScope.extend({ memberId });
export type ScheduleFollower = z.infer<typeof scheduleFollower>;
export const scheduleFollowChange = scheduleFollower.extend({
  scheduleId,
  action: z.enum(["follow", "unfollow"]),
});
export type ScheduleFollowChange = z.infer<typeof scheduleFollowChange>;
export const scheduleList = scheduleScope.extend({
  channelId: channel.optional(),
  memberId,
  isAdmin: z.boolean(),
});
export type ScheduleList = z.infer<typeof scheduleList>;
export const draftOwner = scheduleScope.extend({
  channelId: channel,
  threadTs: timestamp,
  memberId,
});
export type DraftOwner = z.infer<typeof draftOwner>;

const draftFields = z.object({
  prompt: schedulePrompt,
  rule: scheduleRule,
  tz: scheduleZone,
  threadTs: timestamp.nullable(),
  endAt: z.int().nonnegative().nullable().default(null),
  model: modelSpec.nullable().default(null),
  job: jobDraft.nullable().default(null),
});
export const scheduleConnectionFields = {
  connectionIds: scheduleConnectionIds.optional(),
  connectionId: connectionId.nullish(),
};

// Pending Slack drafts and older web clients can still send the singular field.
export function readScheduleConnections<
  T extends z.infer<z.ZodObject<typeof scheduleConnectionFields>>,
>({ connectionIds, connectionId, ...fields }: T) {
  return { ...fields, connectionIds: connectionIds ?? (connectionId ? [connectionId] : []) };
}

export const draftSchedule = draftFields
  .extend(scheduleConnectionFields)
  .transform(readScheduleConnections);
export type DraftSchedule = z.infer<typeof draftSchedule>;

const storedFields = draftFields.extend({ orgId: orgId.nullable() });
const storedDraft = storedFields
  .extend(scheduleConnectionFields)
  .transform(readScheduleConnections);
export type StoredDraft = z.infer<typeof storedDraft>;

export const scheduleEditDraft = z.object({
  scheduleId,
  revision: z.int().nonnegative(),
  edit: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("task"),
      prompt: schedulePrompt,
      connectionIds: scheduleConnectionIds,
    }),
    z.object({ kind: z.literal("time"), rule: clockScheduleRule }),
    z.object({ kind: z.literal("model"), model: modelSpec.nullable() }),
  ]),
});
export type ScheduleEditDraft = z.infer<typeof scheduleEditDraft>;
export const storedScheduleDraft = z.union([
  storedDraft,
  scheduleEditDraft.extend({ orgId: orgId.nullable() }),
]);
/** A schedule set up on the web. It repeats weekly and starts its own thread for each run. */
export const newSchedule = scheduleScope
  .extend({
    channelId: channel,
    memberId,
    prompt: schedulePrompt,
    rule: scheduleRule,
    tz: scheduleZone,
    ...scheduleConnectionFields,
    model: draftFields.shape.model,
  })
  .transform(readScheduleConnections);
export type NewSchedule = z.input<typeof newSchedule>;
export const scheduleRecord = storedFields.extend({
  connectionIds: scheduleConnectionIds,
  id: scheduleId,
  creator: memberId,
  channelId: channel,
  status: z.enum(["active", "paused", "done", "deleted"]),
  nextFireAt: z.int().nullable(),
  timerId: z.string().nullable(),
  notes: z.string(),
  /** Has a webhook URL. Only the secret's hash is stored. */
  webhook: z.boolean(),
  /** Set when the schedule is a job (ADR 0056). */
  job: jobState.nullable(),
});
export type ScheduleRecord = z.infer<typeof scheduleRecord>;

/** What started a run. */
export const scheduleTrigger = z.enum(["timer", "manual", "webhook", "github", "slack", "test"]);
export type ScheduleTrigger = z.infer<typeof scheduleTrigger>;
const historyOutcome = z.enum(["done", "waiting", "failed", "limited"]);
/** A run's history fields: the settled cost of its task and a link to its thread. */
const runReport = {
  cost: z.int().nonnegative().optional(),
  permalink: z
    .url({ protocol: /^https$/ })
    .nullable()
    .optional(),
};

/** A schedule webhook URL's secret: 32 random bytes, base64url. */
export const webhookSecret = z.base64url().length(43);

export const scheduleOccurrence = z.object({ scheduleId, occurrence: z.int().nonnegative() });
export type ScheduleOccurrence = z.infer<typeof scheduleOccurrence>;
export const scheduleLookup = z.object({ workspaceId, scheduleId });
export type ScheduleLookup = z.infer<typeof scheduleLookup>;
export const scheduleRunKey = scheduleOccurrence.extend({ workspaceId });
export type ScheduleRunKey = z.infer<typeof scheduleRunKey>;
export const scheduleFollowerDelivery = scheduleRunKey.extend({
  orgId: scheduleScope.shape.orgId,
  channelId: channel,
  attempt: z.int().positive().optional(),
  text: z.string().min(1),
  format: z.literal("slack").optional(),
});
export type ScheduleFollowerDelivery = z.infer<typeof scheduleFollowerDelivery>;
const scheduleAttempt = scheduleRunKey.extend({ attempt: z.int().positive() });
export const scheduleAnchor = scheduleAttempt.extend({ anchorTs: timestamp });
export type ScheduleAnchor = z.infer<typeof scheduleAnchor>;
const failureDetails = {
  unavailableConnectionId: connectionId.optional(),
  reason: z
    .string()
    .transform((reason) => reason.slice(0, 300))
    .optional(),
};
export const scheduleFinish = scheduleAttempt.extend({
  outcome: z.enum(["queued", "done", "failed", "limited"]),
  // Remove the legacy boolean once all ThreadAgents have been deployed.
  pause: z
    .union([
      z.enum(["connection_unavailable", "model_unavailable", "not_installed"]),
      z.literal(true).transform(() => "connection_unavailable" as const),
    ])
    .optional(),
  ...failureDetails,
  /** The pinned model the run couldn't use. */
  unavailableModel: modelSpec.optional(),
  /** The task runner's spend-limit message, built from a typed billing error. */
  limitMessage: z.string().optional(),
  /** A done run that waits for its creator's approval. */
  waiting: z.literal(true).optional(),
  /** First post made into an existing thread during this run. */
  messageTs: timestamp.optional(),
  ...runReport,
});
export type ScheduleFinish = z.infer<typeof scheduleFinish>;

export const scheduleApprovalCompletion = scheduleRunKey.extend({
  memberId,
  orgId: scheduleScope.shape.orgId,
  messageTs: timestamp.optional(),
});

export const scheduleApprovalFailure = scheduleRunKey.extend({
  memberId,
  outcome: z.literal("failed"),
  pause: z.literal("connection_unavailable"),
  ...failureDetails,
});
export type ScheduleApprovalFailure = z.infer<typeof scheduleApprovalFailure>;

/** A test run's outcome, for its schedule's history. */
export const scheduleTestReport = scheduleRunKey.extend({ outcome: historyOutcome, ...runReport });
export type ScheduleTestReport = z.infer<typeof scheduleTestReport>;

export const scheduleChange = scheduleScope.extend({
  scheduleId,
  memberId,
  isAdmin: z.boolean(),
  action: scheduleAction,
  /** With `pause`: pause only if the schedule still uses this model. */
  unavailableModel: modelSpec.optional(),
});
export type ScheduleChange = z.infer<typeof scheduleChange>;

export const handoverRequest = scheduleChange.omit({ action: true, isAdmin: true }).extend({
  target: memberId.nullable(),
});
export const handoverDecision = scheduleLookup.extend({
  memberId,
  offerId: z.uuid(),
  decision: z.enum(["accept", "decline"]),
});

export const scheduleEndDateChange = scheduleChange.omit({ action: true }).extend({
  endDate: z.string().nullable(),
});
export type ScheduleEndDateChange = z.infer<typeof scheduleEndDateChange>;

export const webhookChange = scheduleChange.extend({ action: z.enum(["create", "delete"]) });
export type WebhookChange = z.infer<typeof webhookChange>;

export const scheduleRunsRequest = scheduleList.extend({ scheduleId });
export type ScheduleRunsRequest = z.infer<typeof scheduleRunsRequest>;

export const scheduleNotes = scheduleLookup.extend({ notes: z.string().max(scheduleNotesLimit) });
export type ScheduleNotes = z.infer<typeof scheduleNotes>;

export const scheduleWebhookCall = scheduleLookup.extend({
  secret: webhookSecret,
  payload: z.string().max(scheduleWebhookBodyLimit),
});
export type ScheduleWebhookCall = z.infer<typeof scheduleWebhookCall>;

export const scheduleGitHubCall = scheduleScope.extend({
  deliveryId: githubDeliveryId,
  event: githubEvent,
});
export type ScheduleGitHubCall = z.infer<typeof scheduleGitHubCall>;

/** One finished run, as `schedule runs` lists it. */
export const scheduleHistoryRow = z.object({
  occurrence: z.int(),
  trigger: scheduleTrigger,
  outcome: historyOutcome,
  cost: z.int().nonnegative(),
  permalink: z.string().nullable(),
  reason: z.string().nullable().optional(),
});
export type ScheduleHistoryRow = z.infer<typeof scheduleHistoryRow>;
