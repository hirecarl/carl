import { slackAttachments } from "./files.js";
import { escapeSlack } from "./escape.js";
import { UpstreamError } from "@carl/core";
import type { ChatMessage, InboundMessage, ThreadRef } from "@carl/core";
import type { SlackAPIClient } from "slack-web-api-client";
import { z } from "zod";
import { slackCall } from "./client.js";
import { markdownParts } from "./stream-plan.js";

const historyLimit = 50;
const channelHistoryLimit = 12;
const viewedHistoryLimit = 30;
const viewedHistoryBytes = 12_000;
const encoder = new TextEncoder();
export const messageTimestamp = z.object({ ts: z.string().min(1) });
const threadSignalPage = z.object({
  messages: z.array(
    z.object({
      ...messageTimestamp.shape,
      user: z.string().optional(),
      bot_id: z.string().optional(),
      app_id: z.string().optional(),
      subtype: z.string().optional(),
      reply_count: z.int().nonnegative().optional(),
      reactions: z
        .array(z.object({ count: z.int().nonnegative(), users: z.array(z.string()) }))
        .optional(),
    }),
  ),
  has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

/** Just one page. The caller owns the lookup budget and pagination. */
export function fetchThreadSignals(
  client: SlackAPIClient,
  ref: ThreadRef,
  oldest: string | undefined,
  inclusive: boolean,
) {
  return slackCall(
    "conversations.replies",
    () =>
      client.conversations.replies({
        channel: ref.channelId,
        ts: ref.threadTs,
        limit: 15,
        ...(oldest && { oldest, inclusive }),
      }),
    threadSignalPage,
  );
}

const slackMessage = z.object({
  ...messageTimestamp.shape,
  text: z.string().optional(),
  files: slackAttachments,
  user: z.string().optional(),
  bot_id: z.string().optional(),
  app_id: z.string().optional(),
  subtype: z.string().optional(),
});
const messageResponse = z.object({
  messages: z.array(slackMessage),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
type SlackMessage = z.infer<typeof slackMessage>;

function compareTimestamps(a: string, b: string) {
  return a.localeCompare(b, "en", { numeric: true });
}

function compareMessages(a: SlackMessage, b: SlackMessage) {
  return compareTimestamps(a.ts, b.ts);
}

function keepMessages(messages: readonly SlackMessage[], pinned: readonly string[], limit: number) {
  const byTs = new Map<string, SlackMessage>();
  for (const message of messages) {
    // The event's copy of the trigger comes last and wins, but Slack's API may know more files.
    const files = byTs.get(message.ts)?.files ?? message.files;
    byTs.set(message.ts, { ...message, files });
  }
  const ordered = [...byTs.values()].sort(compareMessages);
  const required = ordered.filter(({ ts }) => pinned.includes(ts));
  return required
    .concat(ordered.filter(({ ts }) => !pinned.includes(ts)).slice(-(limit - required.length)))
    .sort(compareMessages);
}

/** Carl's own Slack identity. Only messages from it are replayed to the model as Carl's words. */
export interface OwnIdentity {
  readonly userId?: string | undefined;
  readonly botId?: string | undefined;
  readonly appId?: string | undefined;
}

function isOwn(message: SlackMessage, own: OwnIdentity | undefined) {
  if (!own) return false;
  return (
    (own.userId !== undefined && message.user === own.userId) ||
    (own.botId !== undefined && message.bot_id === own.botId) ||
    (own.appId !== undefined && message.app_id === own.appId)
  );
}

function normalizeMessages(
  messages: readonly SlackMessage[],
  context?: ChatMessage["context"],
  own?: OwnIdentity,
) {
  return messages.flatMap((message) => {
    const { text, user, bot_id, subtype, ts, files } = message;
    const authorId = user ?? bot_id;
    if ((text === undefined && (context || !files?.length)) || authorId === undefined) return [];
    const isBot = bot_id !== undefined || subtype === "bot_message";
    // Any other bot or integration is quoted data like a human message, never Carl's own turn.
    const role = !context && isOwn(message, own) ? "bot" : "user";
    return [
      {
        role,
        text: text ?? "",
        authorId,
        isBot,
        messageTs: ts,
        ...(context && { context }),
        ...(!context && !isBot && role === "user" && files?.length && { files }),
      },
    ] satisfies (ChatMessage & { authorId: string; isBot: boolean; messageTs: string })[];
  });
}

function triggerMessage(trigger: InboundMessage) {
  return { ts: trigger.messageTs, user: trigger.userId, text: trigger.text, files: trigger.files };
}

interface ThreadWindow {
  readonly latest?: string;
  readonly anchor?: string;
  readonly fallback?: SlackMessage;
  readonly limit: number;
}

async function readThread(client: SlackAPIClient, ref: ThreadRef, window: ThreadWindow) {
  const { latest, anchor, fallback, limit } = window;
  let recent: SlackMessage[] = fallback ? [fallback] : [];
  const pinned = anchor ? [ref.threadTs, anchor] : [ref.threadTs];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const response = await slackCall(
      "conversations.replies",
      () =>
        client.conversations.replies({
          channel: ref.channelId,
          ts: ref.threadTs,
          limit: historyLimit,
          ...(latest ? { latest, inclusive: true } : {}),
          ...(cursor ? { cursor } : {}),
        }),
      messageResponse,
    );
    const page = latest
      ? response.messages.filter(({ ts }) => compareTimestamps(ts, latest) <= 0)
      : response.messages;
    recent = keepMessages([...page, ...recent], pinned, limit);
    cursor = response.response_metadata?.next_cursor;
    if (cursor) {
      if (seenCursors.has(cursor)) throw new UpstreamError("Slack repeated a thread cursor");
      seenCursors.add(cursor);
    }
  } while (cursor);

  return recent;
}

export async function fetchThread(
  client: SlackAPIClient,
  ref: ThreadRef,
  trigger?: InboundMessage,
  own?: OwnIdentity,
) {
  return normalizeMessages(
    await readThread(client, ref, {
      limit: historyLimit,
      ...(trigger && {
        latest: trigger.messageTs,
        anchor: trigger.messageTs,
        fallback: triggerMessage(trigger),
      }),
    }),
    undefined,
    own,
  );
}

export async function fetchLinkedThread(
  client: SlackAPIClient,
  ref: ThreadRef,
  anchor: string,
  latest: string,
) {
  const thread = normalizeMessages(
    await readThread(client, ref, { anchor, latest, limit: channelHistoryLimit }),
    "linked Slack thread",
  );
  if (!thread.some(({ messageTs }) => messageTs === anchor)) return [];
  return thread.map((message) =>
    message.messageTs === anchor
      ? { ...message, context: "referenced Slack message" as const }
      : message,
  );
}

async function channelHistory(
  client: SlackAPIClient,
  channel: string,
  latest: string,
  limit: number,
  context: NonNullable<ChatMessage["context"]>,
) {
  const response = await slackCall(
    "conversations.history",
    () => client.conversations.history({ channel, latest, limit }),
    messageResponse,
  );
  const preceding = response.messages.filter(({ ts }) => compareTimestamps(ts, latest) < 0);
  return normalizeMessages(keepMessages(preceding, [], limit), context);
}

export function fetchChannelBefore(client: SlackAPIClient, trigger: InboundMessage) {
  return channelHistory(
    client,
    trigger.channelId,
    trigger.messageTs,
    channelHistoryLimit,
    "recent channel history",
  );
}

/**
 * Recent messages from the channel the member is viewing, newest kept first when the excerpt
 * would exceed the byte cap. The first entry names the channel so the model can refer to it.
 */
export async function fetchViewedChannel(
  client: SlackAPIClient,
  channelId: string,
  latest: string,
): Promise<ChatMessage[]> {
  const history = await channelHistory(
    client,
    channelId,
    latest,
    viewedHistoryLimit,
    "message from the channel the user is viewing",
  );
  const kept: ChatMessage[] = [];
  let bytes = 0;
  for (const message of [...history].reverse()) {
    bytes += encoder.encode(message.text).byteLength;
    if (bytes > viewedHistoryBytes) break;
    kept.unshift(message);
  }
  return [
    {
      role: "user",
      text: `Slack channel <#${channelId}> (ID ${channelId}). Its ${String(kept.length)} most recent messages follow, oldest first.`,
      context: "channel the user is viewing",
    },
    ...kept,
  ];
}

export function onlyTrigger(trigger: InboundMessage) {
  return normalizeMessages([triggerMessage(trigger)]);
}

export async function postMessage(
  client: SlackAPIClient,
  ref: { channelId: string; threadTs?: string },
  text: string,
) {
  return slackCall(
    "chat.postMessage",
    () =>
      client.chat.postMessage({
        channel: ref.channelId,
        ...(ref.threadTs && { thread_ts: ref.threadTs }),
        text,
        unfurl_links: false,
        unfurl_media: false,
      }),
    messageTimestamp,
  );
}

/**
 * Posts text the model wrote, which is standard Markdown: `**bold**` in `text` would show its
 * asterisks. Slack takes 12,000 characters at a time, so a longer answer becomes several messages.
 * source: https://docs.slack.dev/reference/methods/chat.postMessage
 */
export async function postMarkdown(
  client: SlackAPIClient,
  ref: { channelId: string; threadTs?: string },
  markdown: string,
  onPost?: (ts: string) => void,
) {
  for (const part of markdownParts(markdown)) {
    const { ts } = await slackCall(
      "chat.postMessage",
      () =>
        client.call("chat.postMessage", {
          channel: ref.channelId,
          ...(ref.threadTs && { thread_ts: ref.threadTs }),
          markdown_text: part,
          unfurl_links: false,
          unfurl_media: false,
        }),
      messageTimestamp,
    );
    onPost?.(ts);
  }
}

export async function updateMessage(
  client: SlackAPIClient,
  channel: string,
  ts: string,
  text: string,
  format?: "plain",
) {
  await slackCall("chat.update", () =>
    client.chat.update({
      channel,
      ts,
      text: format === "plain" ? escapeSlack(text) : text,
      ...(format === "plain" && {
        parse: "none",
        link_names: false,
        blocks: [{ type: "section", text: { type: "plain_text", text } }],
      }),
    }),
  );
}
