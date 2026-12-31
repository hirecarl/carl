import { UpstreamError, withAbort, workspaceId } from "@carl/core";
import type { MemberId, WorkspaceId } from "@carl/core";
import { SlackAPIClient, SlackAPIConnectionError, SlackAPIError } from "slack-web-api-client";
import { z } from "zod";

export interface TokenProvider {
  botToken(workspaceId: WorkspaceId): Promise<string>;
}

export interface SlackClientOptions {
  readonly baseUrl?: string;
}

/**
 * Longest wait for one Slack request. Slack may still finish a request Carl stopped waiting for, so
 * this stays well above Slack's usual response time.
 */
export const slackTimeoutMs = 30_000;

const success = z.object({ ok: z.literal(true) });
const openedConversation = z.object({ channel: z.object({ id: z.string().min(1) }) });
const botWorkspace = z.object({ team_id: workspaceId });
const slackCode = z
  .string()
  .max(100)
  .regex(/^[a-z0-9_]+$/);

/** A Slack error response or rate limit confirms the call was rejected. */
export function isSlackRejection(error: unknown): boolean {
  const cause = error instanceof UpstreamError ? error.cause : error;
  return (
    cause instanceof SlackAPIError ||
    (cause instanceof SlackAPIConnectionError && cause.status === 429)
  );
}

export function slackErrorCode(error: unknown): string {
  const cause = error instanceof UpstreamError ? error.cause : error;
  if (cause instanceof SlackAPIError) {
    return slackCode.safeParse(cause.error).data ?? "slack_api_error";
  }
  if (cause instanceof SlackAPIConnectionError && cause.status === 429) return "ratelimited";
  if (cause instanceof Error && cause.name === "TimeoutError") return "timeout";
  return "upstream";
}

export function createSlackClient(tokens: TokenProvider, options?: SlackClientOptions) {
  return async (workspaceId: WorkspaceId) =>
    new SlackAPIClient(await tokens.botToken(workspaceId), {
      retryHandlers: [],
      ...options,
    });
}

export async function openDm(client: SlackAPIClient, member: MemberId) {
  const { channel } = await slackCall(
    "conversations.open",
    () => client.conversations.open({ users: member }),
    openedConversation,
  );
  return channel.id;
}

export async function slackBotWorkspace(token: string) {
  const client = new SlackAPIClient(token, { retryHandlers: [] });
  return (await slackCall("auth.test", () => client.auth.test(), botWorkspace)).team_id;
}

export async function slackCall(method: string, call: () => Promise<object>): Promise<void>;
export async function slackCall<Output>(
  method: string,
  call: () => Promise<object>,
  schema: z.ZodType<Output>,
): Promise<Output>;
export async function slackCall(
  method: string,
  call: () => Promise<object>,
  schema: z.ZodType = success,
): Promise<unknown> {
  try {
    // The Slack client takes no abort signal, so a call that hangs is left behind, not cancelled.
    const response = await withAbort(AbortSignal.timeout(slackTimeoutMs), call);
    if (!success.safeParse(response).success) throw new UpstreamError("Slack rejected the call");
    return schema.parse(response);
  } catch (cause) {
    throw new UpstreamError(`Slack ${method} failed`, { cause });
  }
}
