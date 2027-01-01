import { z } from "zod";
import { memberId, workspaceId } from "./ids.js";

export const maxMessageFiles = 10;
export const chatAttachment = z.object({
  id: z
    .string()
    .regex(/^F[A-Z0-9]+$/)
    .max(64),
  name: z.string().max(255).optional(),
  mimetype: z.string().max(128).optional(),
  size: z.number().int().nonnegative().optional(),
});
export type ChatAttachment = z.infer<typeof chatAttachment>;

export const inboundMessage = z.object({
  workspaceId,
  channelId: z.string().min(1),
  threadTs: z.string().min(1),
  messageTs: z.string().min(1),
  userId: memberId,
  eventId: z.string().min(1),
  text: z.string(),
  files: z.array(chatAttachment).max(maxMessageFiles).optional(),
  internalChannel: z.boolean().optional(),
  trigger: z.enum(["mention", "direct", "follow-up"]).optional(),
  /** The channel Slack says the author is viewing next to a one-to-one DM with Carl. */
  viewedChannelId: z.string().min(1).optional(),
});

export type InboundMessage = z.infer<typeof inboundMessage>;
