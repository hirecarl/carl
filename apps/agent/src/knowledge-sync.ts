import { UpstreamError } from "@carl/core";
import { slackErrorCode } from "@carl/slack";
import type { SlackChannels } from "@carl/slack";
import { day } from "./knowledge-schema.js";
import type { KnowledgeStore } from "./workspace-knowledge.js";

export async function syncKnowledge(
  store: KnowledgeStore,
  client: SlackChannels,
  config: { calls: number; page: number; days: number; since?: number },
  active: () => boolean,
  now: number,
) {
  const install = store.current();
  if (!install || !active()) return;
  if (install.list_after <= now) {
    const { channels, cursor } = await client.list(install.list_cursor);
    if (!active()) return;
    const scanAt = install.list_cursor ? install.scan_at : now;
    if (cursor && cursor === install.list_cursor)
      throw new UpstreamError("Slack repeated the channel list cursor");
    const toJoin = store.toJoin();
    for (const channel of channels) {
      // Carl learns where he is a member and joins only the channels an admin chose. Channels
      // left out here are marked as not learned when the scan finishes.
      if (!channel.is_member && !toJoin.has(channel.id)) continue;
      if (channel.is_member) store.joined(channel.id, now);
      store.channel(channel.id, channel.is_member ? 2 : 1, Boolean(channel.is_ext_shared), scanAt);
    }
    store.scanned(cursor, scanAt, now);
  }

  const channel = store.nextChannel();
  if (!channel) return;
  const id = channel.channel;
  if (channel.state === 2 && install.history_after > Date.now()) return;
  store.attempted(id, now);
  try {
    const info = await client.info(id);
    if (!active()) return;
    if (!info) {
      store.restrict(id, now);
      return;
    }
    const shared = Boolean(info.is_ext_shared);
    if (!info.is_member) {
      if (!store.toJoin().has(id)) {
        store.restrict(id, now);
        return;
      }
      // Joining is silent: Carl never announces himself in a channel.
      await client.join(id);
      if (!active()) return;
    }
    store.joined(id, now);
    if (!active()) return;
    store.channel(id, 2, shared, now);
    const requestAt = Date.now();
    if (install.history_after > requestAt) return;
    store.historyAfter(requestAt + Math.ceil(60_000 / config.calls));
    const from = Math.max(install.installed_at - config.days * day, config.since ?? 0);
    const oldest = (from / 1_000).toFixed(6);
    const result = await client.history(id, config.page, oldest, channel.oldest_ts);
    if (!active()) return;
    const next = result.oldestTs ?? channel.oldest_ts;
    if (
      result.more &&
      (!next || (channel.oldest_ts && Number(next) >= Number(channel.oldest_ts)))
    ) {
      throw new UpstreamError("Slack history cursor did not advance");
    }
    store.backfill(id, result.messages, next, !result.more, now);
  } catch (error) {
    if (!active()) return;
    if (["channel_not_found", "is_archived", "restricted_action"].includes(slackErrorCode(error))) {
      store.restrict(id, now);
      return;
    }
    throw error;
  }
}
