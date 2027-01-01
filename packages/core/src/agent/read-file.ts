import { isImage, threadImageType } from "./image-file.js";
import { untrusted } from "./task-helpers.js";
import { tool } from "ai";
import { z } from "zod";
import { inboundFileLimits } from "../chat.js";
import type { ChatPlatform } from "../chat.js";
import { ChatPermissionError, ValidationError } from "../errors.js";
import type { ThreadRef } from "../ids.js";
import type { ChatAttachment } from "../inbound.js";

const description =
  "Read a text, CSV, TSV, PDF or XLSX attachment from this Slack thread. For a PDF, page is the first page to read and later pages follow. Excel offset counts rows. Text and PDF offset count characters. Long files take several calls: continue from the next offset in the result.";
const pdfType = "application/pdf";
const xlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const inputSchema = z.object({
  id: z.string().max(64),
  page: z.number().int().min(1).max(10_000).default(1),
  sheet: z.string().max(31).optional(),
  offset: z.number().int().nonnegative().max(inboundFileLimits.bytes).default(0),
  limit: z
    .number()
    .int()
    .positive()
    .max(inboundFileLimits.output)
    .default(inboundFileLimits.output),
});

export const readFileEstimate = JSON.stringify({
  name: "read_file",
  description,
  schema: z.toJSONSchema(inputSchema, { io: "input" }),
});

function decodeText(bytes: Uint8Array) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
  }
  const readable = text
    .replaceAll(/\u001b\[[\d;?]*[a-z]/giu, "")
    .replaceAll(/[^\P{Cc}\t\n\r]/gu, "");
  // NUL or many control characters mean a binary file, while logs may hold a few. An HTML page can
  // be Slack's sign-in form.
  const controls = text.match(/[^\P{Cc}\t\n\r\u001b]/gu)?.length ?? 0;
  if (
    text.includes("\0") ||
    controls > 8 + text.length / 50 ||
    /^\s*<(?:!doctype\s+html|html\b)/iu.test(text)
  )
    throw new ValidationError(
      "Carl can't read this file type yet. He reads text, CSV, TSV, PDF, Excel (.xlsx) and images.",
    );
  return readable;
}

const encoder = new TextEncoder();

/** A section of the text that still fits in one tool result once JSON-escaped. */
function section(text: string, offset: number, limit: number) {
  let end = Math.min(offset + limit, text.length);
  for (;;) {
    // Don't cut an emoji in half: a lone surrogate is not valid text for a provider.
    if (end > offset + 1 && (text.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1;
    const part = text.slice(offset, end).replace(/^[\udc00-\udfff]/, "");
    const size = encoder.encode(JSON.stringify(part)).byteLength;
    if (size <= inboundFileLimits.output) {
      const next = end < text.length ? ` Next offset: ${String(end)}.` : "";
      return `Characters ${String(offset)}–${String(end)} of ${String(text.length)}.${next}\n${part}`;
    }
    end = offset + Math.floor(((end - offset) * inboundFileLimits.output) / (size + 1));
  }
}

export const filePermissionNotice =
  "Carl needs the files:read permission to open attachments. Ask an admin to reinstall Carl. For a self-hosted app, add files:read under OAuth & Permissions before reinstalling.";

export function threadFileReader(
  chat: ChatPlatform,
  ref: ThreadRef,
  files: readonly ChatAttachment[],
  markUntrusted: () => void,
  previousReads = 0,
) {
  const download = chat.downloadFile?.bind(chat);
  let reads = previousReads;
  /** Images the model can see in this conversation. */
  const shown = new Set<string>();
  const opened = new Map<string, Promise<{ bytes: Uint8Array; mimetype: string }>>();

  async function open(id: string, signal: AbortSignal) {
    if (!download || !files.some((file) => file.id === id))
      throw new ValidationError("Only files attached to this Slack thread can be opened.");
    if (reads >= inboundFileLimits.reads)
      throw new ValidationError(
        `Carl can open up to ${String(inboundFileLimits.reads)} files per task.`,
      );
    reads += 1;
    markUntrusted();
    const file = await download(ref, id, signal);
    if (isImage(file.mimetype)) {
      const mimetype = threadImageType(file.bytes);
      if (!mimetype) throw new ValidationError("Carl can't open this image.");
      return { bytes: file.bytes, mimetype };
    }
    const starts = (magic: string) =>
      new TextDecoder("latin1").decode(file.bytes.subarray(0, magic.length)) === magic;
    if (file.mimetype === pdfType || file.mimetype === xlsxType) {
      if (starts(file.mimetype === pdfType ? "%PDF-" : "PK\u0003\u0004")) return file;
      throw new ValidationError("The file does not match its type.");
    }
    // Slack reports many types for code, logs and data, so anything that decodes as text counts.
    decodeText(file.bytes);
    return file;
  }

  /** The file, downloaded once per task. */
  function read(id: string, signal: AbortSignal) {
    const known = opened.get(id);
    if (known) return known;
    const pending = open(id, signal);
    opened.set(id, pending);
    pending.catch(() => opened.delete(id));
    return pending;
  }

  function tools(
    signal: AbortSignal,
    parse?: (
      file: Awaited<ReturnType<typeof read>>,
      offset: number,
      limit: number,
      page: number,
      sheet?: string,
    ) => Promise<ReturnType<typeof untrusted>>,
    unavailable?: string,
  ) {
    if (!download || !files.length) return {};
    return {
      read_file: tool({
        description,
        inputSchema,
        execute: async ({ id, offset, limit, page, sheet }) => {
          try {
            const file = await read(id, signal);
            const { bytes, mimetype } = file;
            if (isImage(mimetype))
              return shown.has(id)
                ? "This image is attached to the conversation: look at it there."
                : "You can't see this image. Carl shows the model up to four images from the newest message with images, if the model accepts images. Ask the member to attach it to a new message.";
            if (mimetype === pdfType || mimetype === xlsxType)
              return parse
                ? await parse(file, offset, limit, page, sheet)
                : `Reading PDFs and Excel files is off. ${unavailable ?? "Ask an admin to configure the CodeSandbox binding."}`;
            return untrusted(section(decodeText(bytes), offset, limit), "head");
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ChatPermissionError) return filePermissionNotice;
            if (error instanceof ValidationError) return error.message;
            return "Carl could not open this Slack file.";
          }
        },
      }),
    };
  }
  return {
    read,
    shown,
    tools,
    get reads() {
      return reads;
    },
  };
}
