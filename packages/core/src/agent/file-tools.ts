import { tool } from "ai";
import { z } from "zod";
import { replyPrivately } from "../chat.js";
import type { ChatFile, ChatPlatform } from "../chat.js";
import { CarlError, ChatPermissionError, ValidationError } from "../errors.js";
import { buildCsv, csvLimits, safeFilename } from "../files/csv.js";
import type { MemberId, ThreadRef } from "../ids.js";
import type { Logger } from "../log.js";

const description = "Prepare a CSV attachment from column headers and structured rows.";
export const csvInstruction =
  "When the user asks for a table, spreadsheet or CSV, call attach_csv with structured rows and keep a short summary in the answer.";
const inputSchema = z.object({
  filename: z.string().min(1).max(120),
  columns: z.array(z.string()).min(1).max(csvLimits.columns),
  rows: z
    .array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
    .max(csvLimits.rows),
  title: z.string().optional(),
});

export const fileToolEstimate = JSON.stringify({
  name: "attach_csv",
  description,
  schema: z.toJSONSchema(inputSchema),
});

const mib = 1024 * 1024;
/** `@carl/slack` caps each upload at the same size. Office files and PDFs often pass 1 MiB. */
const attachmentLimits = { files: 5, fileBytes: 4 * mib, totalBytes: 4 * mib };

/** The files one reply attaches, from any tool, within one set of limits. */
export class Attachments {
  private readonly pending: ChatFile[] = [];
  private bytes = 0;

  get files(): readonly ChatFile[] {
    return this.pending;
  }

  /** Why Carl can't attach another file, when it can't. */
  full(): string | undefined {
    if (this.pending.length >= attachmentLimits.files)
      return `Carl can attach up to ${String(attachmentLimits.files)} files per reply.`;
    if (this.bytes >= attachmentLimits.totalBytes)
      return "Carl can attach up to 4 MiB of files per reply.";
  }

  /** Adds the file, or returns why Carl can't attach it. */
  add(file: ChatFile): string | undefined {
    const size = file.bytes.byteLength;
    const full = this.full();
    if (full) return full;
    if (!size) return `${file.filename} is empty.`;
    if (size > attachmentLimits.fileBytes) return `${file.filename} is larger than 4 MiB.`;
    if (this.bytes + size > attachmentLimits.totalBytes)
      return "Carl can attach up to 4 MiB of files per reply.";
    this.pending.push(file);
    this.bytes += size;
  }

  /** Takes files out of the reply that went somewhere else, such as onto a page. */
  remove(filenames: readonly string[]) {
    for (const filename of filenames) {
      const index = this.pending.findIndex((file) => file.filename === filename);
      const [removed] = index < 0 ? [] : this.pending.splice(index, 1);
      this.bytes -= removed?.bytes.byteLength ?? 0;
    }
  }
}

export function fileTools(attachments: Attachments) {
  return {
    attach_csv: tool({
      description,
      inputSchema,
      execute: ({ filename: name, columns, rows, title }) => {
        const filename = safeFilename(name);
        let refused;
        try {
          const bytes = buildCsv(columns, rows);
          refused = attachments.add({ filename, title: title ?? filename, bytes });
        } catch (error) {
          if (error instanceof ValidationError) return error.message;
          throw error;
        }
        if (refused) return refused;
        const rowCount = `${String(rows.length)} ${rows.length === 1 ? "row" : "rows"}`;
        return `Prepared ${filename} (${rowCount}). Carl attaches it to the reply. Cite your sources in the answer.`;
      },
    }),
  };
}

const permissionNotice =
  "I couldn't attach the file because Carl doesn't have permission to upload files here. Ask a workspace admin to reinstall Carl to grant file uploads.";
const failureNotice = "I couldn't attach the file.";

export async function deliverFiles(
  chat: ChatPlatform,
  ref: ThreadRef,
  memberId: MemberId,
  pending: readonly ChatFile[],
  privateReply: boolean,
  logger: Logger,
): Promise<void> {
  if (!pending.length) return;
  let notice = chat.uploadFile ? undefined : permissionNotice;
  if (chat.uploadFile) {
    for (const file of pending) {
      try {
        await chat.uploadFile(ref, file, privateReply ? memberId : undefined);
      } catch (error) {
        if (error instanceof ChatPermissionError) {
          notice = permissionNotice;
          break;
        } else {
          logger.warn("files.upload.failed", {
            code: error instanceof CarlError ? error.code : "upstream",
          });
          notice ??= failureNotice;
        }
      }
    }
  }
  if (!notice) return;
  try {
    if (privateReply) await replyPrivately(chat, ref, memberId, notice, "");
    else await chat.postMessage(ref, notice);
  } catch (error) {
    logger.warn("files.notice.failed", {
      code: error instanceof CarlError ? error.code : "upstream",
    });
  }
}
