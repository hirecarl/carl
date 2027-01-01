import type { Logger, MemberId, ReplyStream, ThreadRef } from "@carl/core";
import type { ChatStopStreamRequest, SlackAPIClient } from "slack-web-api-client";
import { slackCall, slackErrorCode } from "./client.js";
import { messageTimestamp, postMessage, updateMessage } from "./messages.js";
import { planStreamWrite, takeMarkdown } from "./stream-plan.js";

interface StopStreamRequest extends ChatStopStreamRequest {
  session_status?: "active" | "processing" | "suspended" | "closed";
}

interface Stream {
  ts: string;
  startedAt: number;
  text: string;
}

export async function openReplyStream(
  client: SlackAPIClient,
  ref: ThreadRef,
  recipient: MemberId,
  logger: Logger,
  clock: () => number,
  onPost?: (ts: string) => void,
): Promise<ReplyStream> {
  const { channelId: channel, threadTs, workspaceId } = ref;
  let stream: Stream | undefined;
  let posted: { ts: string; text: string } | undefined;
  let pending = "";
  let continuation: ReturnType<typeof takeMarkdown>["continuation"];
  const startedAt = clock();

  try {
    const { ts } = await slackCall(
      "chat.startStream",
      () =>
        client.chat.startStream({
          channel,
          thread_ts: threadTs,
          recipient_user_id: recipient,
          recipient_team_id: workspaceId,
          markdown_text: "",
        }),
      messageTimestamp,
    );
    stream = { ts, startedAt, text: "" };
  } catch (error) {
    logger.warn("slack.stream.fallback", {
      slack_code: slackErrorCode(error),
    });
    const { ts } = await postMessage(client, ref, "Working on your reply…");
    posted = { ts, text: "" };
  }
  const first = stream ?? posted;
  if (first) onPost?.(first.ts);

  async function stop(ts: string, text: string) {
    const request: StopStreamRequest = {
      channel,
      ts,
      ...(text ? { markdown_text: text } : {}),
      session_status: "active",
    };
    await slackCall("chat.stopStream", () => client.chat.stopStream(request));
  }

  async function write(markdown: string, final: boolean): Promise<void> {
    pending += markdown;
    if (stream) {
      const { ts, startedAt, text } = stream;
      const next = planStreamWrite(startedAt, clock(), text, pending, final);
      const delta = next.part.slice(text.length);
      try {
        if (final || next.split) {
          await stop(ts, delta);
          stream = undefined;
        } else if (delta) {
          await slackCall("chat.appendStream", () =>
            client.chat.appendStream({ channel, ts, markdown_text: delta }),
          );
          stream.text = next.part;
        }
        pending = next.rest;
        continuation = next.continuation;
      } catch (error) {
        // Slack can finalize the stream while an append or stop call is in flight.
        const code = slackErrorCode(error);
        if (code !== "message_not_in_streaming_state") throw error;
        logger.warn("slack.stream.expired", { slack_code: code });
        continuation = takeMarkdown(pending, { written: text, mode: "expire" }).continuation;
        stream = undefined;
      }
      if (stream) return;
    }

    while (pending) {
      const {
        part,
        rest,
        split,
        continuation: carry,
      } = takeMarkdown(pending, {
        written: posted?.text ?? "",
        continuation,
        mode: final ? "finish" : "append",
      });
      if (posted) {
        if (part !== posted.text) await updateMessage(client, channel, posted.ts, part);
        posted.text = part;
      } else if (part) {
        const { ts } = await postMessage(client, ref, part);
        onPost?.(ts);
        posted = { ts, text: part };
      }
      pending = rest;
      continuation = carry;
      if (!split) break;
      posted = undefined;
    }

    if (final && posted?.text === "") {
      const { ts } = posted;
      await updateMessage(client, channel, ts, "No reply was generated.");
    }
  }

  return {
    append: (markdown) => write(markdown, false),
    finish: (final) => write(final ?? "", true),
    fail: (reason) => write(`\n\n${reason}`, true),
  };
}
