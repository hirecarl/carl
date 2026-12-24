import type { MemberId, ThreadRef, WorkspaceId } from "./ids.js";
import type { ChatAttachment, InboundMessage } from "./inbound.js";
import { ValidationError } from "./errors.js";

export interface ChatMessage {
  readonly role: "bot" | "user";
  readonly text: string;
  readonly files?: readonly ChatAttachment[];
  /** Slack user or bot ID of the author, when the platform reports it. */
  readonly authorId?: string;
  /** True for a bot or integration message that is not Carl's own. */
  readonly isBot?: boolean;
  readonly context?:
    | "recent channel history"
    | "linked Slack thread"
    | "referenced Slack message"
    | "Slack link status"
    | "channel the user is viewing"
    | "message from the channel the user is viewing";
}

export interface ReplyStream {
  append(markdown: string): Promise<void>;
  finish(final?: string): Promise<void>;
  fail(reason: string): Promise<void>;
}

export type MemberRole = "admin" | "member" | "ineligible";
export type MemberRoleLookup = MemberRole | "lookup_failed";

export interface ChatFile {
  readonly filename: string;
  readonly title: string;
  readonly bytes: Uint8Array;
}

export const inboundFileLimits = {
  bytes: 5 * 1024 * 1024,
  /** Distinct files per task; reading more of a file already open is free. */
  reads: 8,
  /** Characters per read, and the JSON-escaped bytes that fit in one labeled tool result. */
  output: 14_000,
  timeoutMs: 15_000,
  images: 4,
  /** Four images in base64 stay under the smallest provider request limit (Bedrock, 20 MB). */
  imageBytes: 3_000_000,
  imageSide: 4096,
  imageTokens: 16_384,
};

export interface ChatPlatform {
  downloadFile?(
    ref: ThreadRef,
    id: string,
    signal: AbortSignal,
  ): Promise<{
    bytes: Uint8Array;
    mimetype: string;
  }>;
  fetchThread(ref: ThreadRef, trigger?: InboundMessage): Promise<readonly ChatMessage[]>;
  setStatus(ref: ThreadRef, status: string): Promise<void>;
  openReplyStream(ref: ThreadRef, recipient: MemberId): Promise<ReplyStream>;
  memberRole?(workspace: WorkspaceId, member: MemberId): Promise<MemberRoleLookup>;
  postPrivateMessage?(
    ref: ThreadRef,
    member: MemberId,
    text: string,
    acknowledgment: string,
    /** Set for text the model wrote, which is standard Markdown rather than Slack's own format. */
    format?: "markdown",
  ): Promise<void>;
  uploadFile?(ref: ThreadRef, file: ChatFile, privateTo?: MemberId): Promise<void>;
  postMessage(ref: ThreadRef, markdown: string): Promise<string>;
  updateMessage(ref: ThreadRef, ts: string, text: string, format?: "plain"): Promise<void>;
}

export interface MemberProfiles {
  memberProfile(
    workspaceId: WorkspaceId,
    memberId: MemberId,
  ): Promise<{
    tz?: string;
    isAdmin: boolean;
  }>;
}

export async function replyPrivately(
  chat: ChatPlatform,
  ref: ThreadRef,
  member: MemberId,
  text: string,
  acknowledgment = "I sent you a direct message.",
  format?: "markdown",
) {
  if (!chat.postPrivateMessage)
    throw new ValidationError("Private replies are unavailable on this chat platform.");
  await chat.postPrivateMessage(ref, member, text, acknowledgment, ...(format ? [format] : []));
}
