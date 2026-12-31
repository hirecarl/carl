import { memberId } from "@carl/core";
import type { MediaCallResult, MediaStore, MemberId, TaskId } from "@carl/core";
import { z } from "zod";

/** Generated files stay this long, so a later message can ask for a change. */
export const mediaRetentionMs = 7 * 24 * 60 * 60 * 1_000;
/** Older images than these are dropped, to bound a thread's storage. */
const keptImages = 10;
/** A SQLite value in a Durable Object can be at most 2 MB. */
const chunkBytes = 1024 * 1024;

const earlierRow = z.object({
  id: z.string(),
  kind: z.enum(["image", "speech"]),
  status: z.enum(["started", "done", "failed"]),
  message: z.string(),
  filename: z.string().nullable(),
  title: z.string().nullable(),
  mimeType: z.string().nullable(),
});
const imageRow = z.object({
  id: z.string(),
  label: z.string(),
  member: memberId,
  untrusted: z.int().transform(Boolean),
});
const fileRow = z.object({ mimeType: z.string() });
const chunkRow = z.object({ bytes: z.instanceof(ArrayBuffer) });

/**
 * One thread's media calls and the files they made, in the ThreadAgent's SQLite (ADR 0053). It
 * holds only what Carl generated, for 7 days. Contents are never logged.
 */
export class ThreadMedia implements MediaStore {
  constructor(
    private readonly sql: SqlStorage,
    /** Told when a file was saved, to arrange its deletion. */
    private readonly saved: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS media_calls (
      id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      member_id TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      private INTEGER NOT NULL DEFAULT 0,
      untrusted INTEGER NOT NULL DEFAULT 0,
      filename TEXT,
      title TEXT,
      mime_type TEXT,
      created_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS media_chunks (
      call_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (call_id, seq)
    )`);
    this.expire();
  }

  /** Deletes calls past retention and images beyond the newest few. */
  expire() {
    this.sql.exec("DELETE FROM media_calls WHERE created_at < ?", this.now() - mediaRetentionMs);
    this.sql.exec(
      `DELETE FROM media_calls WHERE kind = 'image' AND status = 'done' AND id NOT IN (
        SELECT id FROM media_calls WHERE kind = 'image' AND status = 'done'
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )`,
      keptImages,
    );
    this.sql.exec("DELETE FROM media_chunks WHERE call_id NOT IN (SELECT id FROM media_calls)");
  }

  private read(id: string) {
    const chunks = this.sql
      .exec("SELECT bytes FROM media_chunks WHERE call_id = ? ORDER BY seq", id)
      .toArray()
      .map((row) => new Uint8Array(chunkRow.parse(row).bytes));
    const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  earlier(taskId: TaskId) {
    const rows = this.sql
      .exec(
        `SELECT id, kind, status, message, filename, title, mime_type AS mimeType
        FROM media_calls WHERE task_id = ? ORDER BY rowid`,
        taskId,
      )
      .toArray()
      .map((row) => earlierRow.parse(row));
    return Promise.resolve(
      rows.map(({ id, kind, status, message, filename, title, mimeType }) => ({
        kind,
        status,
        message,
        output:
          filename === null || title === null || mimeType === null
            ? undefined
            : { filename, title, mimeType, bytes: this.read(id) },
      })),
    );
  }

  start({ taskId, kind, member }: Parameters<MediaStore["start"]>[0]) {
    const id = crypto.randomUUID().replaceAll("-", "");
    this.sql.exec(
      `INSERT INTO media_calls (id, task_id, kind, member_id, status, created_at)
      VALUES (?, ?, ?, ?, 'started', ?)`,
      id,
      taskId,
      kind,
      member,
      this.now(),
    );
    return Promise.resolve(id);
  }

  async finish(id: string, result: MediaCallResult) {
    const { status, message, output, label = "" } = result;
    for (let seq = 0; seq * chunkBytes < (output?.bytes.byteLength ?? 0); seq++) {
      const chunk = output?.bytes.slice(seq * chunkBytes, (seq + 1) * chunkBytes);
      this.sql.exec(
        "INSERT INTO media_chunks (call_id, seq, bytes) VALUES (?, ?, ?)",
        id,
        seq,
        chunk?.buffer,
      );
    }
    this.sql.exec(
      `UPDATE media_calls SET status = ?, message = ?, label = ?, private = ?, untrusted = ?,
        filename = ?, title = ?, mime_type = ? WHERE id = ?`,
      status,
      message,
      label,
      result.private ? 1 : 0,
      result.untrusted ? 1 : 0,
      output?.filename ?? null,
      output?.title ?? null,
      output?.mimeType ?? null,
      id,
    );
    this.expire();
    if (output) await this.saved();
  }

  images(viewer: MemberId) {
    return Promise.resolve(
      this.sql
        .exec(
          `SELECT id, label, member_id AS member, untrusted FROM media_calls
          WHERE kind = 'image' AND status = 'done' AND (private = 0 OR member_id = ?)
          ORDER BY created_at, rowid`,
          viewer,
        )
        .toArray()
        .map((row) => imageRow.parse(row)),
    );
  }

  image(id: string, viewer: MemberId) {
    const [row] = this.sql
      .exec(
        `SELECT mime_type AS mimeType FROM media_calls
        WHERE id = ? AND kind = 'image' AND status = 'done' AND (private = 0 OR member_id = ?)`,
        id,
        viewer,
      )
      .toArray();
    return Promise.resolve(
      row === undefined
        ? undefined
        : { mimeType: fileRow.parse(row).mimeType, bytes: this.read(id) },
    );
  }
}
