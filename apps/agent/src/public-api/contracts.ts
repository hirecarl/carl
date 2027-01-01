import { memberId, orgId, taskId, workspaceId } from "@carl/core";
import type { MemberId, TokenCount } from "@carl/core";
import { z } from "zod";

/** ADR 0055. Starts and unfinished tasks are counted in storage, requests in memory. */
export const apiLimits = {
  tokensPerMember: 10,
  promptCharacters: 32_000,
  bodyBytes: 128 * 1024,
  requestsPerMinute: { token: 120, workspace: 600 },
  startsPerHour: { token: 60, workspace: 300 },
  unfinished: { token: 5, workspace: 20 },
  /** The longest one read waits for a task to change. */
  waitMs: 25_000,
} as const;

const tokenPattern = /^carl_(\w+)_[\w-]{43}$/;

/** The workspace a token names. Whether the token is real is for that workspace to say. */
export function tokenWorkspace(token: string) {
  return workspaceId.safeParse(tokenPattern.exec(token)?.[1]).data;
}

const apiTaskId = taskId.refine((id) => /^task_[0-9a-f]{32}$/.test(id));

/** Slack event IDs and schedule runs never look like this, so the ID alone names the source. */
export function isApiTask(id: string) {
  return apiTaskId.safeParse(id).success;
}

/** Sent through the queue. The request text stays in the workspace until the thread claims it. */
export const apiJob = z.object({
  kind: z.literal("api"),
  workspaceId,
  thread: z.string().min(1).max(512),
  taskId: apiTaskId,
});
export type ApiJob = z.infer<typeof apiJob>;

export const apiRequest = z.object({
  token: z.string().regex(tokenPattern),
  call: z.discriminatedUnion("action", [
    z.object({ action: z.literal("check") }),
    z.object({
      action: z.literal("start"),
      prompt: z.string().trim().min(1).max(apiLimits.promptCharacters),
      idempotencyKey: z.string().min(1).max(255).optional(),
    }),
    z.object({
      action: z.literal("read"),
      id: z.string(),
      waitMs: z.int().min(0).max(apiLimits.waitMs),
    }),
    z.object({ action: z.literal("stop"), id: z.string() }),
  ]),
});
export type ApiCall = z.input<typeof apiRequest>["call"];

/** What each refusal means over HTTP. None says anything about another member or workspace. */
export const apiErrors = {
  invalid_token: [401, "The access token is missing, wrong, expired or revoked."],
  access_off: [403, "API access is off for this Slack workspace. An admin can turn it on."],
  not_a_member: [403, "This token's owner isn't an active full member of the Slack workspace."],
  not_allowed: [403, "An admin hasn't chosen this token's owner to use Carl."],
  invalid_request: [400, "Check the request and try again."],
  unsupported_parameter: [400, "Carl doesn't support this option."],
  model_not_found: [404, "Carl's only model is `carl`."],
  not_found: [404, "Not found."],
  idempotency_conflict: [409, "This Idempotency-Key was used for a different request."],
  approval_required: [409, "Carl needs approval in Slack before the task can go on."],
  task_stopped: [409, "The task was stopped."],
  approval_expired: [409, "Nobody approved the request in Slack in time, so Carl stopped."],
  payload_too_large: [413, "The request body is larger than 128 KiB."],
  unsupported_media_type: [415, "Content-Type must be application/json."],
  rate_limited: [429, "Too many requests. Try again later."],
  too_many_tasks: [429, "Too many unfinished tasks. Wait for one to finish or stop one."],
  plan_inactive: [402, "Carl needs an active plan before it can take new tasks."],
  no_model_key: [402, "The workspace uses its own AI key, but none is saved."],
  limit_reached: [402, "The task reached a spend limit or ran out of credits."],
  task_failed: [500, "Carl couldn't finish this task. Its Slack thread may say why."],
  paused: [503, "Carl is paused for a few minutes. Nothing was charged."],
  unavailable: [503, "Carl is temporarily unavailable."],
  timeout: [504, "Carl is still working."],
} as const satisfies Record<string, readonly [number, string]>;
export type ApiErrorCode = keyof typeof apiErrors;

export interface ApiRefusal {
  readonly kind: "refused";
  readonly code: ApiErrorCode;
  readonly message?: string;
  /** The request field that is wrong. */
  readonly param?: string;
  readonly retryAfterSeconds?: number;
}

export type ApiTaskStatus =
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "completed"
  | "stopped"
  | "limited"
  | "failed"
  | "expired";

/** The one view of a task that leaves the workspace. */
export interface ApiTask {
  readonly id: string;
  readonly status: ApiTaskStatus;
  readonly answer: string | null;
  readonly error: { readonly code: ApiErrorCode; readonly message: string } | null;
  /** The thread, or the approval request the task waits on. */
  readonly slack_url: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ApiTaskResult {
  readonly kind: "task";
  readonly task: ApiTask;
  readonly usage?: TokenCount | undefined;
}
export type ApiResult = ApiRefusal | ApiTaskResult | { readonly kind: "ok" };

export const isUnfinished = ({ status }: Pick<ApiTask, "status">) =>
  status === "queued" || status === "running";

const tokenId = z.string().regex(/^[a-z2-7]{6}$/);
export const apiCaller = z.object({ workspaceId, memberId, orgId: orgId.optional() });
export const apiAccessChange = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("create"),
    name: z.string().trim().min(1).max(60),
    expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365)]).nullable(),
  }),
  z.object({ kind: z.literal("revoke"), id: tokenId }),
  z.object({ kind: z.literal("access"), enabled: z.boolean() }),
]);
export type ApiAccessChange = z.output<typeof apiAccessChange>;

export interface ApiTokenSummary {
  readonly id: string;
  readonly name: string;
  readonly memberId: MemberId;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly lastUsedAt: number | null;
}
