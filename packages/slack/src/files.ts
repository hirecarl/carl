import { ChatPermissionError, UpstreamError, ValidationError } from "@carl/core";
import type { ChatFile } from "@carl/core";
import type { SlackAPIClient } from "slack-web-api-client";
import { chatAttachment, inboundFileLimits, maxMessageFiles } from "@carl/core";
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

// source: https://docs.slack.dev/reference/objects/file-object/
// Slack sends null for the name of an unnamed file.
const slackAttachment = z
  .object({ id: z.unknown(), name: z.unknown(), mimetype: z.unknown(), size: z.unknown() })
  .partial()
  .transform((file) =>
    Object.fromEntries(Object.entries(file).filter(([, value]) => value !== null)),
  )
  .pipe(chatAttachment);

/** A message's files. One Carl can't use is left out and never fails the message around it. */
export const slackAttachments = z
  .array(z.unknown())
  .transform((files) =>
    files.slice(0, maxMessageFiles).flatMap((file) => {
      const parsed = slackAttachment.safeParse(file);
      return parsed.success ? [parsed.data] : [];
    }),
  )
  .optional()
  .catch(undefined);

const tooLarge = "This file is over Carl’s 5 MiB download limit.";

const fileInfo = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  file: z
    .object({
      id: z.string(),
      mimetype: z.string().optional(),
      url_private: z.url().optional(),
      url_private_download: z.url().optional(),
      size: z.number().optional(),
      original_w: z.number().optional(),
      original_h: z.number().optional(),
      thumb_1024: z.url().optional(),
      thumb_960: z.url().optional(),
      thumb_720: z.url().optional(),
      thumb_480: z.url().optional(),
      thumb_360: z.url().optional(),
      is_external: z.boolean().optional(),
      mode: z.string().optional(),
    })
    .optional(),
});

type SlackFileInfo = NonNullable<z.infer<typeof fileInfo>["file"]>;

const modelImages = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Slack's own thumbnail, for an image too large for a model or of a type models can't read. */
function thumbnail(file: SlackFileInfo) {
  const { mimetype = "", size = 0, original_w = 0, original_h = 0 } = file;
  if (!mimetype.startsWith("image/") || mimetype === "image/svg+xml") return;
  if (
    modelImages.has(mimetype) &&
    size <= inboundFileLimits.imageBytes &&
    Math.max(original_w, original_h) <= inboundFileLimits.imageSide
  )
    return;
  return file.thumb_1024 ?? file.thumb_960 ?? file.thumb_720 ?? file.thumb_480 ?? file.thumb_360;
}

export async function downloadSlackFile(token: string, id: string, taskSignal: AbortSignal) {
  const signal = AbortSignal.any([taskSignal, AbortSignal.timeout(inboundFileLimits.timeoutMs)]);
  const headers = { Authorization: `Bearer ${token}` };
  // source: https://docs.slack.dev/reference/methods/files.info/
  const info = new URL("https://slack.com/api/files.info");
  info.searchParams.set("file", id);
  const metadata = await fetch(info, { headers, signal, redirect: "manual" });
  if (!metadata.ok) throw new ValidationError("Slack could not look up this file.");
  const parsed = fileInfo.safeParse(await metadata.json());
  if (parsed.data?.error === "missing_scope") throw new ChatPermissionError("files:read");
  const file = parsed.data?.ok ? parsed.data.file : undefined;
  const thumb = file && thumbnail(file);
  const location = thumb ?? file?.url_private_download ?? file?.url_private;
  if (
    file?.id !== id ||
    file.is_external ||
    file.mode === "external" ||
    file.mode === "tombstone" ||
    !location
  )
    throw new ValidationError("Slack did not provide a downloadable copy of this file.");
  if (!thumb && (file.size ?? 0) > inboundFileLimits.bytes) throw new ValidationError(tooLarge);

  // source: https://docs.slack.dev/messaging/working-with-files/#downloading-files
  const url = new URL(location);
  if (url.origin !== "https://files.slack.com" || url.username || url.password)
    throw new ValidationError("Slack did not provide a download URL on its file host.");
  const response = await fetch(url, { headers, signal, redirect: "manual" });
  if (
    !response.ok ||
    !response.body ||
    response.headers.get("content-type")?.includes("text/html")
  ) {
    await response.body?.cancel();
    throw new ValidationError("Slack did not return file contents.");
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(inboundFileLimits.bytes);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array))
        throw new ValidationError("Slack did not return file bytes.");
      if (size + value.byteLength > bytes.byteLength) throw new ValidationError(tooLarge);
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return { bytes: bytes.subarray(0, size), mimetype: file.mimetype ?? "" };
}
