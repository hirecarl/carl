import { memberId, workspaceId } from "@carl/core";
import { z } from "zod";

const channelId = z.string().regex(/^C[A-Z0-9]+$/);
const timestamp = z.string().regex(/^\d{1,12}\.\d{6}$/);
export const publicMessage = z.object({
  ts: timestamp,
  user: memberId,
  text: z.string(),
  thread_ts: timestamp.optional(),
});
export const slackScheduleMessage = z.object({
  workspaceId,
  eventId: z.string().min(1),
  channelId,
  ts: timestamp,
  user: memberId,
  text: z.string().max(40_000),
});
export type SlackScheduleMessage = z.infer<typeof slackScheduleMessage>;

export type PublicMessage = z.output<typeof publicMessage>;

const channelEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("observed"), channelId, message: publicMessage }),
  z.object({
    kind: z.enum(["channel_created", "member_joined_channel", "channel_restricted"]),
    channelId,
  }),
]);

export const channelObservation = z.object({
  workspaceId,
  eventId: z.string().min(1),
  event: channelEvent,
});
export type ChannelObservation = z.output<typeof channelObservation>;

const created = z.object({
  channel: z.object({ id: channelId, is_private: z.literal(false).optional() }),
});
const joined = z.object({ channel: channelId, channel_type: z.literal("C"), user: memberId });

export function channelLifecycle(
  event: { type: string; subtype?: unknown; channel?: unknown },
  botUsers: readonly string[],
) {
  if (event.subtype === "channel_convert_to_private" || event.subtype === "channel_archive") {
    const id = channelId.safeParse(event.channel).data;
    if (id) return { kind: "channel_restricted", channelId: id } as const;
  }
  if (event.type === "channel_created") {
    const parsed = created.safeParse(event);
    if (parsed.success)
      return { kind: "channel_created", channelId: parsed.data.channel.id } as const;
  }
  if (event.type === "member_joined_channel") {
    const parsed = joined.safeParse(event);
    if (parsed.success && botUsers.includes(parsed.data.user)) {
      return { kind: "member_joined_channel", channelId: parsed.data.channel } as const;
    }
  }
}

export function observePublicMessage(event: {
  channel_type?: string | undefined;
  channel: string;
}) {
  if (event.channel_type !== "channel") return;
  return channelEvent.safeParse({ kind: "observed", channelId: event.channel, message: event })
    .data;
}
