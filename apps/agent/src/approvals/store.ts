import {
  approvalWait,
  inboundMessage,
  memberId,
  orgId,
  pendingCall,
  suspendedTask,
  taskId,
} from "@carl/core";
import type {
  InboundMessage,
  OrgId,
  PendingCall,
  SuspendedTask,
  TaskId,
  ThreadRef,
} from "@carl/core";
import type { Agent } from "agents";
import { z } from "zod";
import { approvalId, threadRef } from "../job.js";

/** Decided requests are kept this long, so late clicks and retries still find them. */
const keptMs = 7 * 24 * 60 * 60 * 1_000;

const status = z.enum(["pending", "running", "approved", "rejected", "expired"]);
const stored = <Output>(schema: z.ZodType<Output>) =>
  z
    .string()
    .transform((text): unknown => JSON.parse(text))
    .pipe(schema);

const approvalRow = z.object({
  id: approvalId,
  task_id: taskId,
  requester: memberId,
  org_id: orgId.nullable(),
  status,
  card_channel: z.string().nullable(),
  card_ts: z.string().nullable(),
  thread: stored(threadRef),
  trigger: stored(inboundMessage).nullable(),
  schedule_id: z.string().nullable(),
  call: stored(pendingCall),
  state: stored(suspendedTask).nullable(),
  created_at: z.int(),
  expires_at: z.int(),
  decided_by: memberId.nullable(),
  decided_at: z.int().nullable(),
});
export type ApprovalRow = z.output<typeof approvalRow>;
const taskRow = z.object({ task_id: taskId });

export interface NewApproval {
  readonly taskId: TaskId;
  readonly requester: string;
  readonly orgId: OrgId | undefined;
  readonly thread: ThreadRef;
  readonly trigger: InboundMessage | undefined;
  readonly scheduleId: string | undefined;
  readonly call: PendingCall;
  readonly state: SuspendedTask;
  readonly now: number;
}

/** A random 128-bit approval ID, in hex. */
function newApprovalId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A ThreadAgent's approval requests and the working state of the task waiting on each. */
export class ApprovalStore {
  constructor(private readonly sql: Agent<Env>["sql"]) {
    sql`CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, requester TEXT NOT NULL, org_id TEXT,
      status TEXT NOT NULL, card_channel TEXT, card_ts TEXT, thread TEXT NOT NULL, trigger TEXT,
      schedule_id TEXT, call TEXT NOT NULL, state TEXT, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, decided_by TEXT, decided_at INTEGER
    )`;
  }

  create(input: NewApproval) {
    this.sql`DELETE FROM approvals WHERE expires_at < ${input.now - keptMs}`;
    const id = newApprovalId();
    const expiresAt = input.now + approvalWait(input.call).ms;
    const trigger = input.trigger ? JSON.stringify(input.trigger) : null;
    this.sql`INSERT INTO approvals (id, task_id, requester, org_id, status, thread, trigger,
        schedule_id, call, state, created_at, expires_at)
      VALUES (${id}, ${input.taskId}, ${input.requester}, ${input.orgId ?? null}, 'pending',
        ${JSON.stringify(input.thread)}, ${trigger}, ${input.scheduleId ?? null},
        ${JSON.stringify(input.call)}, ${JSON.stringify(input.state)}, ${input.now}, ${expiresAt})`;
    return { id, expiresAt };
  }

  setCard(id: string, channel: string, ts: string) {
    this.sql`UPDATE approvals SET card_channel = ${channel}, card_ts = ${ts} WHERE id = ${id}`;
  }

  get(id: string): ApprovalRow | undefined {
    const [row] = this.sql`SELECT * FROM approvals WHERE id = ${id}`;
    return row && approvalRow.parse(row);
  }

  /** Tasks still waiting on a decision or resuming after one: their stored results stay. */
  waitingTasks(): TaskId[] {
    return taskRow
      .array()
      .parse(this.sql`SELECT task_id FROM approvals WHERE status IN ('pending', 'running')`)
      .map(({ task_id }) => task_id);
  }

  /** The pending request that keeps a browser open, if there is one. */
  browserWait() {
    return z
      .object({ id: approvalId, task_id: taskId })
      .array()
      .parse(
        this.sql`SELECT id, task_id FROM approvals
          WHERE status = 'pending' AND json_extract(call, '$.kind') = 'browser'`,
      );
  }

  /**
   * Records a decision if the request is still pending and unexpired. Only the first valid click
   * wins; undefined means a later click, a retry or an expired request.
   */
  decide(id: string, next: "running" | "rejected", by: string, now: number) {
    const [row] = this.sql`UPDATE approvals SET status = ${next}, decided_by = ${by},
      decided_at = ${now}
      WHERE id = ${id} AND status = 'pending' AND expires_at > ${now} RETURNING *`;
    return row && approvalRow.parse(row);
  }

  /**
   * Marks a pending request expired and deletes the waiting task's working state. A decided
   * request whose resumed task never finished (the object restarted) loses its state too.
   */
  expire(id: string) {
    this.sql`UPDATE approvals SET state = NULL, status = CASE status WHEN 'running' THEN
      'approved' ELSE status END WHERE id = ${id} AND status != 'pending'`;
    const [row] = this.sql`UPDATE approvals SET status = 'expired', state = NULL
      WHERE id = ${id} AND status = 'pending' RETURNING *`;
    return row && approvalRow.parse(row);
  }

  /** The resumed task finished: its working state is deleted (ADR 0009). */
  finish(id: string, final: "approved" | "rejected") {
    this.sql`UPDATE approvals SET status = ${final}, state = NULL WHERE id = ${id}`;
  }

  /** The task id of a request, for deleting its stored results. */
  taskOf(id: string): TaskId | undefined {
    const [row] = this.sql`SELECT task_id FROM approvals WHERE id = ${id}`;
    return row && taskRow.parse(row).task_id;
  }
}
