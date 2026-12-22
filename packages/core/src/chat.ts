import type { MemberId, ThreadRef, WorkspaceId } from "./ids.js";
import type { InboundMessage } from "./inbound.js";
import { ValidationError } from "./errors.js";

export interface ChatMessage {
  readonly role: "bot" | "user";
  readonly text: string;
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

export interface ChatPlatform {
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
