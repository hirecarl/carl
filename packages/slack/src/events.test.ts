import { SignatureError, ValidationError } from "@carl/core";
import { signSlackRequest, slackMention, slackUrlVerification } from "@carl/testing";
import { expect, it } from "vitest";
import { parseSlackEvent, readSlackRetry, verifySignature } from "./index.js";

it("checks the raw body and the five-minute signing window", async () => {
  const body = JSON.stringify(slackMention);
  const headers = await signSlackRequest(body, "secret", 1_700_000_000);
  const now = 1_700_000_000_000;
  await expect(verifySignature(body, headers, "secret", now + 300_000)).resolves.toBeUndefined();
  await expect(verifySignature(body, headers, "wrong", now)).rejects.toThrow(SignatureError);
  await expect(verifySignature(body, headers, "secret", now + 300_001)).rejects.toThrow(
    SignatureError,
  );
  await expect(verifySignature(body, headers, "secret", now - 300_001)).rejects.toThrow(
    SignatureError,
  );
  await expect(verifySignature(body + " ", headers, "secret", now)).rejects.toThrow(SignatureError);
  headers.set("x-slack-signature", "v0=bad");
  await expect(verifySignature(body, headers, "secret", now)).rejects.toThrow(SignatureError);
});

it("normalizes mentions, thread replies and URL verification", () => {
  const { event, event_id, team_id } = slackMention;
  expect(parseSlackEvent(slackUrlVerification)).toEqual({
    kind: "challenge",
    challenge: slackUrlVerification.challenge,
  });
  const expected = {
    kind: "message",
    message: {
      workspaceId: team_id,
      channelId: event.channel,
      threadTs: event.ts,
      messageTs: event.ts,
      userId: event.user,
      eventId: event_id,
      text: event.text,
      trigger: "mention",
    },
  };
  expect(parseSlackEvent(slackMention)).toEqual(expected);
  expect(
    parseSlackEvent({
      ...slackMention,
      event: { ...event, type: "message", thread_ts: "1700000000.000000" },
    }),
  ).toEqual({
    ...expected,
    message: { ...expected.message, threadTs: "1700000000.000000", trigger: "follow-up" },
  });
  expect(() => parseSlackEvent({ ...slackMention, event: { type: "app_mention" } })).toThrow(
    ValidationError,
  );
});

it("ignores channel chatter and the message copy of a mention, while accepting DMs", () => {
  const event = { ...slackMention.event, type: "message" };
  expect(parseSlackEvent({ ...slackMention, event })).toEqual({ kind: "ignored" });
  expect(
    parseSlackEvent({
      ...slackMention,
      event: { ...event, thread_ts: "1700000000.000000" },
      authorizations: [{ user_id: "U_carl", is_bot: true }],
    }),
  ).toEqual({ kind: "ignored" });
  expect(
    parseSlackEvent({ ...slackMention, event: { ...event, channel: "D_direct" } }),
  ).toMatchObject({ kind: "message", message: { trigger: "direct" } });
});

it("ignores other events, bot authors and message subtypes", () => {
  expect(parseSlackEvent({ type: "future_envelope" })).toEqual({ kind: "ignored" });
  expect(parseSlackEvent({ type: "event_callback", event: { type: "future_event" } })).toEqual({
    kind: "ignored",
  });

  const event = { ...slackMention.event, type: "message" };
  for (const marker of [
    { subtype: "message_changed" },
    { bot_id: "B_carl" },
    { bot_profile: {} },
  ]) {
    expect(parseSlackEvent({ ...slackMention, event: { ...event, ...marker } })).toEqual({
      kind: "ignored",
    });
  }
  expect(
    parseSlackEvent({
      ...slackMention,
      event,
      authorizations: [{ user_id: event.user, is_bot: true }],
    }),
  ).toEqual({ kind: "ignored" });
});

it.each([
  ["app_uninstalled", { type: "app_uninstalled" }, true],
  ["a bot token revocation", { type: "tokens_revoked", tokens: { bot: ["U_carl"] } }, true],
  ["a user token revocation", { type: "tokens_revoked", tokens: { oauth: ["U_member"] } }, false],
])("extracts lifecycle metadata for %s", (_name, event, revokesBot) => {
  expect(parseSlackEvent({ ...slackMention, event })).toEqual({
    kind: "lifecycle",
    type: event.type,
    workspaceId: slackMention.team_id,
    eventId: slackMention.event_id,
    revokesBot,
    occurredAt: slackMention.event_time * 1_000,
  });
});

it("rejects a lifecycle event without an event time", () => {
  const payload = { ...slackMention, event_time: undefined, event: { type: "app_uninstalled" } };
  expect(() => parseSlackEvent(payload)).toThrow("Invalid Slack event payload");
});

it("reads retry headers with zero as the default attempt", () => {
  const headers = new Headers();
  expect(readSlackRetry(headers)).toEqual({ number: 0, reason: null });
  headers.set("x-slack-retry-num", "2");
  headers.set("x-slack-retry-reason", "http_timeout");
  expect(readSlackRetry(headers)).toEqual({ number: 2, reason: "http_timeout" });
  headers.set("x-slack-retry-num", "-1");
  expect(readSlackRetry(headers).number).toBe(0);
});

it("observes public channel chatter and preserves existing reply and mention jobs", () => {
  const input = {
    ...slackMention,
    event: { ...slackMention.event, channel: "C123", channel_type: "channel", type: "message" },
  };
  expect(parseSlackEvent(input)).toMatchObject({
    kind: "observed",
    observation: {
      workspaceId: input.team_id,
      eventId: input.event_id,
      event: {
        kind: "observed",
        channelId: "C123",
        message: { ts: input.event.ts, user: input.event.user, text: input.event.text },
      },
    },
  });
  const thread = { ...input, event: { ...input.event, thread_ts: "1700000000.000000" } };
  expect(parseSlackEvent(thread)).toMatchObject({
    kind: "message",
    message: { trigger: "follow-up" },
    observation: { event: { message: { thread_ts: thread.event.thread_ts } } },
  });
  expect(
    parseSlackEvent({ ...input, event: { ...input.event, type: "app_mention" } }),
  ).toMatchObject({
    kind: "message",
    observation: { event: { kind: "observed" } },
  });
  expect(parseSlackEvent({ ...input, event: { ...input.event, channel_type: "group" } })).toEqual({
    kind: "ignored",
  });
  expect(parseSlackEvent({ ...input, event: { ...input.event, subtype: "bot_message" } })).toEqual({
    kind: "ignored",
  });
  expect(
    parseSlackEvent({
      ...input,
      event: { ...input.event, type: "app_mention", channel_type: "group" },
    }),
  ).not.toHaveProperty("observation");
});

it("handles created channels and only Carl's own membership event", () => {
  const base = { ...slackMention, authorizations: [{ user_id: "UCARL", is_bot: true }] };
  expect(
    parseSlackEvent({ ...base, event: { type: "channel_created", channel: { id: "C123" } } }),
  ).toMatchObject({
    kind: "channel_created",
    observation: { event: { channelId: "C123" } },
  });
  const event = {
    type: "member_joined_channel",
    channel: "C123",
    channel_type: "C",
    user: "UCARL",
  };
  expect(parseSlackEvent({ ...base, event })).toMatchObject({
    kind: "member_joined_channel",
    observation: { event: { channelId: "C123" } },
  });
  expect(parseSlackEvent({ ...base, event: { ...event, user: "UOTHER" } })).toEqual({
    kind: "ignored",
  });
  expect(parseSlackEvent({ ...base, event: { ...event, channel_type: "G" } })).toEqual({
    kind: "ignored",
  });
  expect(
    parseSlackEvent({
      ...base,
      event: { type: "message", subtype: "channel_convert_to_private", channel: "C123" },
    }),
  ).toMatchObject({
    kind: "channel_restricted",
    observation: { event: { channelId: "C123" } },
  });
});

// Envelope and event shapes from https://docs.slack.dev/reference/events/app_context_changed,
// https://docs.slack.dev/reference/events/app_home_opened and
// https://docs.slack.dev/reference/events/agent_session_stopped.
const envelope = {
  token: "XXYYZZ",
  team_id: "T123ABC456",
  api_app_id: "A123ABC456",
  type: "event_callback",
  authorizations: [
    { team_id: "T123ABC456", user_id: "U123ABC456", is_bot: false, is_enterprise_install: false },
  ],
  event_id: "Ev123ABC456",
  event_time: 123456789,
};
const viewedContext = {
  entities: [
    {
      type: "slack#/types/message_context",
      value: { message_ts: "1782919931.619439", channel_id: "C01AB234CDE" },
      team_id: "T012345ABCDE",
    },
    { type: "slack#/types/channel_id", value: "C012345ABCDE", team_id: "T01A2B3C4D" },
  ],
};

it("reads the most relevant viewed channel from app_context_changed", () => {
  const event = {
    type: "app_context_changed",
    user: "U123ABC456",
    context: {
      entities: [
        { type: "slack#/types/canvas_id", value: "F0123CANVAS" },
        { type: "slack#/types/channel_id", value: "C01234ABDCE", team_id: "T0ABCDE6543" },
      ],
    },
  };
  expect(parseSlackEvent({ ...envelope, event })).toEqual({
    kind: "context_changed",
    workspaceId: "T123ABC456",
    userId: "U123ABC456",
    viewedChannelId: "C01234ABDCE",
  });
  expect(parseSlackEvent({ ...envelope, event: { ...event, context: {} } })).toEqual({
    kind: "context_changed",
    workspaceId: "T123ABC456",
    userId: "U123ABC456",
  });
  // The docs example omits the viewer. Such context cannot be attributed, so it is dropped.
  expect(parseSlackEvent({ ...envelope, event: { ...event, user: undefined } })).toEqual({
    kind: "ignored",
  });
  const malformed = {
    ...event,
    context: { entities: [{ type: "slack#/types/channel_id", value: "../C1" }] },
  };
  expect(parseSlackEvent({ ...envelope, event: malformed })).toEqual({
    kind: "context_changed",
    workspaceId: "T123ABC456",
    userId: "U123ABC456",
  });
});

it("separates the Messages tab from the Home tab and reads its context", () => {
  const event = {
    type: "app_home_opened",
    user: "U012345ABCDE",
    channel: "D0123ABCDEF",
    tab: "messages",
    event_ts: "1515449522000016",
    context: viewedContext,
  };
  const opened = {
    kind: "messages_opened",
    workspaceId: "T123ABC456",
    userId: "U012345ABCDE",
    channelId: "D0123ABCDEF",
  };
  expect(parseSlackEvent({ ...envelope, event })).toEqual({
    ...opened,
    viewedChannelId: "C01AB234CDE",
  });
  expect(parseSlackEvent({ ...envelope, event: { ...event, context: undefined } })).toEqual(opened);
  expect(parseSlackEvent({ ...envelope, event: { ...event, tab: "home" } })).toEqual({
    kind: "home_opened",
    workspaceId: "T123ABC456",
    userId: "U012345ABCDE",
  });
  expect(parseSlackEvent({ ...envelope, event: { ...event, tab: "about" } })).toEqual({
    kind: "ignored",
  });
  expect(() => parseSlackEvent({ ...envelope, event: { ...event, channel: undefined } })).toThrow(
    ValidationError,
  );
});

it("attaches app_context only to a one-to-one DM, never to a group DM or channel", () => {
  const event = {
    type: "message",
    channel: "D024BE91L",
    user: "U2147483697",
    text: "Summarize this channel",
    ts: "1355517523.000005",
    event_ts: "1355517523.000005",
    channel_type: "im",
    app_context: viewedContext,
  };
  expect(parseSlackEvent({ ...envelope, event })).toMatchObject({
    kind: "message",
    message: { trigger: "direct", viewedChannelId: "C01AB234CDE" },
  });
  const group = { ...event, channel: "G024BE91L", channel_type: "mpim" };
  const parsed = parseSlackEvent({ ...envelope, event: group });
  expect(parsed).toMatchObject({ kind: "message", message: { trigger: "direct" } });
  expect(parsed).not.toHaveProperty("message.viewedChannelId");
  const mention = { ...event, type: "app_mention", channel: "C024BE91L", channel_type: "channel" };
  expect(parseSlackEvent({ ...envelope, event: mention })).not.toHaveProperty(
    "message.viewedChannelId",
  );
  // A DM never names itself as the viewed channel.
  const self = { entities: [{ type: "slack#/types/channel_id", value: "D024BE91L" }] };
  expect(
    parseSlackEvent({ ...envelope, event: { ...event, app_context: self } }),
  ).not.toHaveProperty("message.viewedChannelId");
});

it("routes a stop to its thread and acknowledges title changes without work", () => {
  const stopped = {
    channel: "C0123ABC456",
    event_ts: "1783536983.783769",
    streaming_message_ts: ["1782234987.693923"],
    thread_ts: "1782234671.392669",
    type: "agent_session_stopped",
    user: "U123ABC456",
  };
  expect(parseSlackEvent({ ...envelope, event: stopped })).toEqual({
    kind: "session_stopped",
    ref: { workspaceId: "T123ABC456", channelId: "C0123ABC456", threadTs: "1782234671.392669" },
    userId: "U123ABC456",
  });
  expect(() =>
    parseSlackEvent({ ...envelope, event: { ...stopped, thread_ts: undefined } }),
  ).toThrow(ValidationError);
  const titled = {
    channel: "C0123ABC456",
    event_ts: "1783536983.783769",
    previous_title: "Scuba diving research",
    team_id: "T0123ABC456",
    thread_ts: "1782234671.392669",
    title: "Bora Bora trip prep",
    type: "agent_session_title_changed",
    user: "U123ABC456",
  };
  expect(parseSlackEvent({ ...envelope, event: titled })).toEqual({ kind: "ignored" });
});

it("exposes only eligible Slack messages as schedule candidates", () => {
  const event = {
    ...slackMention.event,
    type: "message",
    channel: "C123",
    channel_type: "channel",
    ts: "1700000000.000001",
    text: "failed",
  };
  const callback = {
    ...slackMention,
    authorizations: [{ is_bot: true, user_id: "U_CARL" }],
  };
  expect(parseSlackEvent({ ...callback, event })).toHaveProperty("scheduleMessage.text", "failed");
  expect(parseSlackEvent({ ...callback, event: { ...event, thread_ts: event.ts } })).toHaveProperty(
    "scheduleMessage.text",
    "failed",
  );
  for (const patch of [
    { thread_ts: "1700000000.000002" },
    { channel_type: "group" },
    { channel_type: "im", channel: "D123" },
    { user: "U_CARL" },
    { bot_id: "B123" },
    { bot_profile: {} },
    { app_id: "A123" },
    { workflow_id: "W123" },
    { subtype: "message_changed" },
    { subtype: "channel_join" },
    { team: "T_OTHER" },
    { user_team: "T_OTHER" },
    { source_team: "T_OTHER" },
    { text: "<@U_CARL> failed" },
    { type: "app_mention" },
  ]) {
    expect(parseSlackEvent({ ...callback, event: { ...event, ...patch } })).not.toHaveProperty(
      "scheduleMessage",
    );
  }
  expect(parseSlackEvent({ ...callback, event, is_ext_shared_channel: true })).not.toHaveProperty(
    "scheduleMessage",
  );
});

it("routes attachment-only DMs and thread replies without learning or triggers", () => {
  const files = [{ id: "F123", mimetype: "text/plain", name: "notes.txt", size: 12 }];
  const event = { ...slackMention.event, type: "message", subtype: "file_share", text: "", files };
  const parse = (changes: Partial<typeof event> & { thread_ts?: string }) =>
    parseSlackEvent({ ...slackMention, event: { ...event, ...changes } });
  expect(parse({ channel: "D_direct" })).toMatchObject({
    kind: "message",
    message: { trigger: "direct", text: "", files },
  });
  const reply = parse({ thread_ts: "1700000000.000000" });
  expect(reply).toMatchObject({ kind: "message", message: { trigger: "follow-up", files } });
  expect(reply).not.toHaveProperty("observation");
  expect(parse({})).toEqual({ kind: "ignored" });
  expect(parse({ type: "app_mention" })).toMatchObject({
    kind: "message",
    message: { trigger: "mention", files },
  });
  expect(
    parseSlackEvent({
      ...slackMention,
      event: { ...event, text: "<@U_carl> read this", thread_ts: "1700000000.000000" },
      authorizations: [{ user_id: "U_carl", is_bot: true }],
    }),
  ).toEqual({ kind: "ignored" });
});

it("keeps a message whose files have no name or can't be read", () => {
  const files = [{ id: "F1", name: null, mimetype: null }, { id: 7 }, "junk"];
  const event = { ...slackMention.event, files };
  expect(parseSlackEvent({ ...slackMention, event })).toMatchObject({
    kind: "message",
    message: { files: [{ id: "F1" }] },
  });
  expect(
    parseSlackEvent({ ...slackMention, event: { ...slackMention.event, files: "junk" } }),
  ).toMatchObject({ kind: "message" });
});
