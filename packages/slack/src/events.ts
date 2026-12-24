import { slackAttachments } from "./files.js";
import { ValidationError, inboundMessage, memberId, workspaceId } from "@carl/core";
import type { InboundMessage, MemberId, ThreadRef, WorkspaceId } from "@carl/core";
import { z } from "zod";
import { viewedChannel } from "./app-context.js";
import { channelLifecycle, observePublicMessage, slackScheduleMessage } from "./channel-events.js";
import type { ChannelObservation, SlackScheduleMessage } from "./channel-events.js";

const envelopeType = z.object({ type: z.string() });
const challenge = z.object({ challenge: z.string().min(1) });
const callbackEvent = z.object({ event: z.looseObject({ type: z.string() }) });
const callback = z.object({
  team_id: workspaceId,
  event_id: z.string().min(1),
  is_ext_shared_channel: z.boolean().optional(),
  authorizations: z
    .array(
      z.object({
        user_id: z.string(),
        is_bot: z.boolean(),
      }),
    )
    .optional(),
});

const message = z.object({
  user: z.string().min(1),
  channel: z.string().min(1),
  text: z.string().optional(),
  files: slackAttachments,
  ts: z.string().min(1),
  thread_ts: z.string().min(1).optional(),
  channel_type: z.string().optional(),
  // source: https://docs.slack.dev/ai/developing-agents#app-context
  app_context: z.unknown().optional(),
});

const scheduleMessageEvent = z.object({
  team: workspaceId.optional(),
  user_team: workspaceId.optional(),
  source_team: workspaceId.optional(),
});

const lifecycleType = z.enum(["app_uninstalled", "tokens_revoked"]);
const homeOpened = z.object({ user: memberId });
const lifecycleEnvelope = z.object({ event_time: z.int().positive() });
const revokedTokens = z.object({
  tokens: z.object({ bot: z.array(z.string()).optional() }).optional(),
});
const teamOnly = z.object({ team_id: workspaceId });
// source: https://docs.slack.dev/reference/events/app_home_opened
const messagesOpened = z.object({
  user: memberId,
  channel: z.string().min(1),
  context: z.unknown().optional(),
});
// source: https://docs.slack.dev/reference/events/app_context_changed
// The docs example omits `user`; Slack's SDK types it as required:
// source: https://github.com/slackapi/node-slack-sdk/blob/main/packages/types/src/events/app.ts
const contextChanged = z.object({ user: memberId, context: z.unknown().optional() });
// source: https://docs.slack.dev/reference/events/agent_session_stopped
const sessionStopped = z.object({
  user: memberId,
  channel: z.string().min(1),
  thread_ts: z.string().min(1),
});

type SlackEvent =
  | { kind: "challenge"; challenge: string }
  | { kind: "home_opened"; workspaceId: WorkspaceId; userId: MemberId }
  | {
      kind: "messages_opened";
      workspaceId: WorkspaceId;
      userId: MemberId;
      /** The member's DM with Carl. */
      channelId: string;
      viewedChannelId?: string;
    }
  | {
      kind: "context_changed";
      workspaceId: WorkspaceId;
      userId: MemberId;
      /** Absent when the member is no longer viewing a channel. */
      viewedChannelId?: string;
    }
  | { kind: "session_stopped"; ref: ThreadRef; userId: MemberId }
  | { kind: "message"; message: InboundMessage; observation?: ChannelObservation }
  | {
      kind: "observed" | "channel_created" | "member_joined_channel" | "channel_restricted";
      observation: ChannelObservation;
      scheduleMessage?: SlackScheduleMessage;
    }
  | {
      kind: "lifecycle";
      type: z.infer<typeof lifecycleType>;
      workspaceId: WorkspaceId;
      eventId: string;
      /** False when Slack revoked only user tokens and the bot token still works. */
      revokesBot: boolean;
      /** Epoch milliseconds, so a late event cannot undo a newer install. */
      occurredAt: number;
    }
  | { kind: "ignored" };

function read<Value>(schema: z.ZodType<Value>, value: unknown): Value {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ValidationError("Invalid Slack event payload");
  return parsed.data;
}

function parseAgentEvent(
  event: z.infer<typeof callbackEvent>["event"],
  payload: unknown,
): SlackEvent | undefined {
  switch (event.type) {
    case "app_home_opened": {
      const { team_id } = read(teamOnly, payload);
      if (event.tab === "home") {
        const { user } = read(homeOpened, event);
        return { kind: "home_opened", workspaceId: team_id, userId: user };
      }
      if (event.tab !== "messages") return { kind: "ignored" };
      const { user, channel, context } = read(messagesOpened, event);
      const viewedChannelId = viewedChannel(context, channel);
      return {
        kind: "messages_opened",
        workspaceId: team_id,
        userId: user,
        channelId: channel,
        ...(viewedChannelId && { viewedChannelId }),
      };
    }
    case "app_context_changed": {
      const { team_id } = read(teamOnly, payload);
      // Context that names no viewer cannot be attributed to anyone, so it is dropped.
      const parsed = contextChanged.safeParse(event);
      if (!parsed.success) return { kind: "ignored" };
      const viewedChannelId = viewedChannel(parsed.data.context);
      return {
        kind: "context_changed",
        workspaceId: team_id,
        userId: parsed.data.user,
        ...(viewedChannelId && { viewedChannelId }),
      };
    }
    case "agent_session_stopped": {
      const { team_id } = read(teamOnly, payload);
      const { user, channel, thread_ts } = read(sessionStopped, event);
      return {
        kind: "session_stopped",
        ref: { workspaceId: team_id, channelId: channel, threadTs: thread_ts },
        userId: user,
      };
    }
    // Subscribed so the session UI works; Carl keeps no session titles of its own.
    // source: https://docs.slack.dev/reference/events/agent_session_title_changed
    case "agent_session_title_changed":
      return { kind: "ignored" };
    default:
      return undefined;
  }
}

export function parseSlackEvent(payload: unknown): SlackEvent {
  const { type } = read(envelopeType, payload);
  if (type === "url_verification") {
    return { kind: "challenge", ...read(challenge, payload) };
  }
  if (type !== "event_callback") return { kind: "ignored" };

  const { event } = read(callbackEvent, payload);
  const agentEvent = parseAgentEvent(event, payload);
  if (agentEvent) return agentEvent;
  const lifecycle = lifecycleType.safeParse(event.type);
  const channelSignal =
    event.type === "channel_created" ||
    event.type === "member_joined_channel" ||
    (event.type === "message" &&
      (event.subtype === "channel_convert_to_private" || event.subtype === "channel_archive"));
  if (
    !channelSignal &&
    !lifecycle.success &&
    event.type !== "message" &&
    event.type !== "app_mention"
  ) {
    return { kind: "ignored" };
  }
  const { team_id, event_id, authorizations, is_ext_shared_channel } = read(callback, payload);
  if (channelSignal) {
    const signal = channelLifecycle(
      event,
      authorizations?.filter((auth) => auth.is_bot).map((auth) => auth.user_id) ?? [],
    );
    return signal
      ? {
          kind: signal.kind,
          observation: { workspaceId: team_id, eventId: event_id, event: signal },
        }
      : { kind: "ignored" };
  }
  if (lifecycle.success) {
    const { event_time } = read(lifecycleEnvelope, payload);
    const revokesBot =
      lifecycle.data === "app_uninstalled" ||
      (read(revokedTokens, event).tokens?.bot?.length ?? 0) > 0;
    return {
      kind: "lifecycle",
      type: lifecycle.data,
      workspaceId: team_id,
      eventId: event_id,
      revokesBot,
      occurredAt: event_time * 1_000,
    };
  }
  if (
    (event.subtype !== undefined && event.subtype !== "file_share") ||
    event.bot_id !== undefined ||
    event.bot_profile !== undefined ||
    authorizations?.some((auth) => auth.is_bot && auth.user_id === event.user)
  ) {
    return { kind: "ignored" };
  }

  const parsed = read(message, event);
  const { channel, channel_type, ts, thread_ts, user, text = "", files, app_context } = parsed;
  // source: https://docs.slack.dev/reference/events/message/file_share/
  if (parsed.text === undefined && !files?.length) return { kind: "ignored" };
  const observed =
    event.subtype === "file_share" || files?.length ? undefined : observePublicMessage(parsed);
  const observation = observed && { workspaceId: team_id, eventId: event_id, event: observed };
  const isOneToOne = channel_type === "im" || (channel_type !== "mpim" && channel.startsWith("D"));
  const isDirect = isOneToOne || channel_type === "mpim";
  const trigger = event.type === "app_mention" ? "mention" : isDirect ? "direct" : "follow-up";
  if (trigger === "follow-up") {
    const mentionsCarl = authorizations?.some(
      (auth) => auth.is_bot && text.includes(`<@${auth.user_id}>`),
    );
    if (!thread_ts || thread_ts === ts || mentionsCarl) {
      if (!observation) return { kind: "ignored" };
      const eligible =
        (!thread_ts || thread_ts === ts) &&
        !mentionsCarl &&
        !is_ext_shared_channel &&
        event.app_id === undefined &&
        event.workflow_id === undefined &&
        scheduleMessageEvent.safeParse(event).data;
      const scheduleMessage =
        eligible &&
        [eligible.team, eligible.user_team, eligible.source_team].every(
          (team) => team === undefined || team === team_id,
        ) &&
        slackScheduleMessage.safeParse({
          workspaceId: team_id,
          eventId: event_id,
          channelId: channel,
          ts,
          user,
          text,
        }).data;
      return { kind: "observed", observation, ...(scheduleMessage && { scheduleMessage }) };
    }
  }
  // Only a one-to-one DM is private to its author, so only it may carry what they are viewing.
  const viewedChannelId =
    trigger === "direct" && isOneToOne ? viewedChannel(app_context, channel) : undefined;
  return {
    kind: "message",
    ...(observation && { observation }),
    message: inboundMessage.parse({
      workspaceId: team_id,
      channelId: channel,
      threadTs: thread_ts ?? ts,
      messageTs: ts,
      userId: user,
      eventId: event_id,
      text,
      ...(files?.length && { files }),
      ...(is_ext_shared_channel !== undefined && { internalChannel: !is_ext_shared_channel }),
      trigger,
      ...(viewedChannelId && { viewedChannelId }),
    }),
  };
}
