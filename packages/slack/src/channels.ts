import { UpstreamError, memberId, workspaceId } from "@carl/core";
import { SlackAPIClient, SlackAPIConnectionError } from "slack-web-api-client";
import { z } from "zod";
import { publicMessage } from "./channel-events.js";
import { slackCall, slackErrorCode } from "./client.js";

const cursorMetadata = z.object({ next_cursor: z.string().optional() }).optional();
export const publicChannel = z.object({
  id: z.string().regex(/^C[A-Z0-9]+$/),
  is_channel: z.literal(true),
  is_private: z.literal(false),
  is_archived: z.literal(false),
  is_member: z.boolean().optional(),
  is_ext_shared: z.boolean().optional(),
});
const page = z.object({
  channels: z.array(z.unknown()),
  response_metadata: cursorMetadata,
});
const history = z.object({
  messages: z.array(z.unknown()),
  has_more: z.boolean().optional(),
  response_metadata: cursorMetadata,
});
const user = z.object({
  user: z.object({
    is_bot: z.boolean().optional(),
    is_restricted: z.boolean().optional(),
    is_ultra_restricted: z.boolean().optional(),
    team_id: workspaceId.optional(),
    real_name: z.string().optional(),
    name: z.string().optional(),
  }),
});
const identity = z.object({
  team_id: workspaceId,
  user_id: memberId,
  bot_id: z.string().optional(),
  url: z.url({ protocol: /^https$/, hostname: /(^|\.)slack\.com$/ }),
  team: z.string().trim().optional(),
});
const channelResponse = z.object({ channel: z.object({ id: z.string().min(1) }) });

export class SlackChannels {
  private readonly client: SlackAPIClient;

  constructor(token: string) {
    this.client = new SlackAPIClient(token, { retryHandlers: [] });
  }

  identity() {
    return slackCall("auth.test", () => this.client.auth.test(), identity);
  }

  /** Revokes the token this client uses. One Slack already refuses counts as revoked. */
  async revoke() {
    try {
      await slackCall("auth.revoke", () => this.client.auth.revoke());
    } catch (error) {
      if (!["invalid_auth", "token_revoked", "account_inactive"].includes(slackErrorCode(error)))
        throw error;
    }
  }

  async list(cursor: string) {
    const result = await slackCall(
      "conversations.list",
      () =>
        this.client.conversations.list({
          types: ["public_channel"],
          exclude_archived: true,
          limit: 200,
          ...(cursor && { cursor }),
        }),
      page,
    );
    return {
      channels: result.channels.flatMap((row) => publicChannel.safeParse(row).data ?? []),
      cursor: result.response_metadata?.next_cursor ?? "",
    };
  }

  info(id: string) {
    return slackCall(
      "conversations.info",
      () => this.client.conversations.info({ channel: id }),
      z.object({ channel: z.unknown() }),
    ).then((result) => publicChannel.safeParse(result.channel).data);
  }

  join(id: string) {
    return slackCall("conversations.join", () => this.client.conversations.join({ channel: id }));
  }

  async history(id: string, limit: number, oldest: string, latest: string) {
    const result = await slackCall(
      "conversations.history",
      () =>
        this.client.conversations.history({
          channel: id,
          limit,
          oldest,
          ...(latest && { latest }),
        }),
      history,
    );
    const oldestTs = result.messages
      .flatMap(
        (row) =>
          publicMessage.shape.ts.safeParse(
            z.looseObject({ ts: z.unknown() }).safeParse(row).data?.ts,
          ).data ?? [],
      )
      .sort((a, b) => Number(a) - Number(b))[0];
    if ((result.has_more === true || Boolean(result.response_metadata?.next_cursor)) && !oldestTs) {
      throw new UpstreamError("Slack history did not provide a pagination boundary");
    }
    const messages = result.messages.flatMap((row) => {
      const parsed = publicMessage.loose().safeParse(row).data;
      if (
        !parsed ||
        parsed.subtype !== undefined ||
        parsed.bot_id !== undefined ||
        parsed.bot_profile !== undefined
      )
        return [];
      return [publicMessage.parse(parsed)];
    });
    return {
      messages,
      oldestTs,
      more: result.has_more === true || Boolean(result.response_metadata?.next_cursor),
    };
  }

  user(id: string) {
    return slackCall("users.info", () => this.client.users.info({ user: id }), user).then(
      (result) => result.user,
    );
  }

  async openDm(id: string) {
    const result = await slackCall(
      "conversations.open",
      () => this.client.conversations.open({ users: id }),
      channelResponse,
    );
    return result.channel.id;
  }

  post(channel: string, text: string) {
    return slackCall("chat.postMessage", () =>
      this.client.chat.postMessage({
        channel,
        text,
        unfurl_links: false,
        unfurl_media: false,
      }),
    );
  }
}

export function retryAfterMs(error: unknown) {
  const cause = error instanceof UpstreamError ? error.cause : error;
  if (!(cause instanceof SlackAPIConnectionError) || cause.status !== 429) return;
  const seconds = Number(cause.headers?.get("retry-after") ?? 60);
  return seconds > 0 && Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : 60_000;
}
