import type { MemberId, WorkspaceId } from "@carl/core";
import { SlackAPIClient } from "slack-web-api-client";
import { z } from "zod";
import { publicChannel } from "./channels.js";
import { slackCall } from "./client.js";
import { outsider, slackUser } from "./slack-user.js";

/** Slack allows about 20 list calls a minute, and the learning sync shares them. */
const MAX_PAGES = 5;
const PAGE_SIZE = 1000;

export interface SlackName {
  readonly id: string;
  readonly name: string;
  /** Tells apart two people with the same name. */
  readonly detail?: string;
  /** A channel Carl is in, so he can post there. */
  readonly joined?: true;
}

export interface SlackNames {
  readonly names: readonly SlackName[];
  /** The workspace has more than Carl lists. */
  readonly partial: boolean;
}

const page = z.object({
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const channelPage = page.extend({ channels: z.array(z.unknown()) });
const memberPage = page.extend({ members: z.array(z.unknown()) });
const namedChannel = publicChannel.extend({ name: z.string().min(1) });
const namedMember = slackUser.extend({
  id: z.string().min(1),
  name: z.string().min(1),
  real_name: z.string().min(1).optional().catch(undefined),
});

async function collect(
  load: (cursor: string) => Promise<{ names: readonly SlackName[]; next: string | undefined }>,
): Promise<SlackNames> {
  const names: SlackName[] = [];
  let cursor = "";
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const result = await load(cursor);
    names.push(...result.names);
    cursor = result.next ?? "";
    if (!cursor) break;
  }
  return { names: names.toSorted((a, b) => a.name.localeCompare(b.name)), partial: cursor !== "" };
}

/** Current public channels not shared with another company: all of them, or one member's. */
function publicChannels(token: string, member?: MemberId) {
  const client = new SlackAPIClient(token, { retryHandlers: [] });
  return collect(async (cursor) => {
    const request = {
      types: ["public_channel" as const],
      exclude_archived: true,
      limit: PAGE_SIZE,
      ...(cursor && { cursor }),
    };
    const result = await (member
      ? slackCall(
          "users.conversations",
          () => client.users.conversations({ ...request, user: member }),
          channelPage,
        )
      : slackCall("conversations.list", () => client.conversations.list(request), channelPage));
    return {
      names: result.channels.flatMap((row) => {
        const { data } = namedChannel.safeParse(row);
        return data && !data.is_ext_shared
          ? [
              {
                id: data.id,
                name: data.name,
                ...(data.is_member && { joined: true as const }),
              },
            ]
          : [];
      }),
      next: result.response_metadata?.next_cursor,
    };
  });
}

/** Public channels Carl may learn from. */
export const channelNames = (token: string) => publicChannels(token);

/** The public channels this member has joined, whether or not Carl is in them. */
export const memberChannels = (token: string, member: MemberId) => publicChannels(token, member);

/** Full members of the workspace: no apps, guests or people who left. */
export function memberNames(token: string, workspace: WorkspaceId) {
  const client = new SlackAPIClient(token, { retryHandlers: [] });
  return collect(async (cursor) => {
    const result = await slackCall(
      "users.list",
      () => client.users.list({ limit: PAGE_SIZE, ...(cursor && { cursor }) }),
      memberPage,
    );
    return {
      names: result.members.flatMap((row) => {
        const { data } = namedMember.safeParse(row);
        if (!data || data.deleted || data.is_bot || data.id === "USLACKBOT") return [];
        if (outsider(data, workspace)) return [];
        return [{ id: data.id, name: data.real_name ?? data.name, detail: `@${data.name}` }];
      }),
      next: result.response_metadata?.next_cursor,
    };
  });
}
