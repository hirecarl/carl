import { watchBaseline } from "@carl/core";
import type { WatchBaseline, WatchValidators } from "@carl/core";
import type { Agent } from "agents";
import { z } from "zod";

/** A workspace's schedules can watch at most this many addresses at once. */
export const watchLimit = 20;
/** Consecutive failed checks before the owner hears about it. */
const failuresBeforeNotice = 3;
const longestBackoffMs = 6 * 60 * 60_000;

const stateRow = z.object({
  baseline: z.string().nullable(),
  etag: z.string().nullable(),
  last_modified: z.string().nullable(),
  failures: z.int(),
});
const failureRow = z.object({ failures: z.int(), notified: z.int() });

/** How long to wait after this many failures in a row: the interval, doubling up to six hours. */
export function watchDelay(minutes: number, failures: number) {
  const step = minutes * 60_000;
  return Math.max(step, Math.min(step * 2 ** Math.max(0, failures - 1), longestBackoffMs));
}

/** What each watch saw last. A separate table, so an older deployment ignores it. */
export class ScheduleWatches {
  constructor(private readonly sql: Agent<Env>["sql"]) {
    sql`CREATE TABLE IF NOT EXISTS schedule_watches (
      schedule_id TEXT PRIMARY KEY NOT NULL,
      baseline TEXT,
      etag TEXT,
      last_modified TEXT,
      failures INTEGER NOT NULL DEFAULT 0,
      notified INTEGER NOT NULL DEFAULT 0
    )`;
  }

  read(id: string) {
    const raw = this.sql`SELECT * FROM schedule_watches WHERE schedule_id = ${id}`[0];
    if (!raw) return { validators: {}, failures: 0 };
    const row = stateRow.parse(raw);
    const baseline: WatchBaseline | undefined =
      row.baseline === null ? undefined : watchBaseline.parse(JSON.parse(row.baseline));
    // Without a baseline, a 304 would leave nothing to compare the next change with.
    const validators: WatchValidators = baseline
      ? { etag: row.etag ?? undefined, lastModified: row.last_modified ?? undefined }
      : {};
    return { baseline, validators, failures: row.failures };
  }

  save(id: string, baseline: WatchBaseline, { etag, lastModified }: WatchValidators) {
    this.sql`INSERT INTO schedule_watches (schedule_id, baseline, etag, last_modified)
      VALUES (${id}, ${JSON.stringify(baseline)}, ${etag ?? null}, ${lastModified ?? null})
      ON CONFLICT (schedule_id) DO UPDATE SET baseline = excluded.baseline, etag = excluded.etag,
        last_modified = excluded.last_modified, failures = 0, notified = 0`;
  }

  /** Ends a failure streak, so the next one is reported again. */
  recover(id: string) {
    this.sql`UPDATE schedule_watches SET failures = 0, notified = 0 WHERE schedule_id = ${id}`;
  }

  /** Counts a failed check. `notify` is true once per streak. */
  fail(id: string) {
    const { failures, notified } = failureRow.parse(
      this.sql`INSERT INTO schedule_watches (schedule_id, failures) VALUES (${id}, 1)
        ON CONFLICT (schedule_id) DO UPDATE SET failures = failures + 1
        RETURNING failures, notified`[0],
    );
    const notify = !notified && failures >= failuresBeforeNotice;
    if (notify) this.setNotified(id, true);
    return { failures, notify };
  }

  setNotified(id: string, notified: boolean) {
    this.sql`UPDATE schedule_watches SET notified = ${Number(notified)} WHERE schedule_id = ${id}`;
  }

  remove(id: string) {
    this.sql`DELETE FROM schedule_watches WHERE schedule_id = ${id}`;
  }
}
