import { ChatPermissionError, UpstreamError, ValidationError } from "@carl/core";
import type { ChatFile } from "@carl/core";
import type { SlackAPIClient } from "slack-web-api-client";
import { z } from "zod";
import { slackCall, slackErrorCode, slackTimeoutMs } from "./client.js";

const uploadTicket = z.object({
  upload_url: z.url({ protocol: /^https$/, hostname: /^[^.]+(?:\.[^.]+)*\.slack\.com$/i }),
  file_id: z.string().min(1),
});
const uploadComplete = z.object({ files: z.array(z.object({ id: z.string().min(1) })).min(1) });

export function validateFileSize(bytes: Uint8Array): void {
  if (!bytes.byteLength) throw new ValidationError("Slack requires a nonempty file.");
  if (bytes.byteLength > 4 * 1024 * 1024)
    throw new ValidationError("Slack files can be up to 4 MiB.");
}

const officeType = "application/vnd.openxmlformats-officedocument";
const contentTypes = new Map([
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["webp", "image/webp"],
  ["mp3", "audio/mpeg"],
  ["docx", `${officeType}.wordprocessingml.document`],
  ["pptx", `${officeType}.presentationml.presentation`],
  ["xlsx", `${officeType}.spreadsheetml.sheet`],
]);

async function sendBytes(url: string, bytes: Uint8Array, contentType: string): Promise<void> {
  // source: https://docs.slack.dev/messaging/working-with-files/
  // A network failure can leave the upload accepted, so each step runs once.
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: new Uint8Array(bytes),
      redirect: "manual",
      signal: AbortSignal.timeout(slackTimeoutMs),
    });
    await response.body?.cancel();
    if (response.status === 200) return;
  } catch (cause) {
    throw new UpstreamError("Slack byte upload failed", { cause });
  }
  throw new UpstreamError("Slack rejected the byte upload");
}

export async function uploadSlackFile(
  client: SlackAPIClient,
  { filename, title, bytes }: ChatFile,
  channelId: string,
  threadTs?: string,
): Promise<void> {
  try {
    // source: https://docs.slack.dev/reference/methods/files.getUploadURLExternal/
    const { upload_url, file_id } = await slackCall(
      "files.getUploadURLExternal",
      () => client.files.getUploadURLExternal({ filename, length: bytes.byteLength }),
      uploadTicket,
    );
    const extension = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
    const contentType = contentTypes.get(extension) ?? "application/octet-stream";
    await sendBytes(upload_url, bytes, contentType);
    // source: https://docs.slack.dev/reference/methods/files.completeUploadExternal/
    await slackCall(
      "files.completeUploadExternal",
      () =>
        client.files.completeUploadExternal({
          files: [{ id: file_id, title }],
          channel_id: channelId,
          ...(threadTs !== undefined && { thread_ts: threadTs }),
        }),
      uploadComplete,
    );
  } catch (error) {
    const code = slackErrorCode(error);
    if (code === "missing_scope" || code === "not_allowed_token_type") {
      throw new ChatPermissionError("files:write", { cause: error });
    }
    throw error;
  }
}
