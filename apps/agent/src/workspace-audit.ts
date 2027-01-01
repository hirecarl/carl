import {
  auditApproval,
  auditDetail,
  auditExport,
  auditFilter,
  auditMetadata,
  auditPermalink,
  auditRetentionMs,
  auditRowLimit,
  connectionId,
  memberId,
  orgId,
  workspaceId,
} from "@carl/core";
import type { AuditFilter, AuditSetting, Logger, MemberId, OrgId } from "@carl/core";
import { z } from "zod";
import { errorCode } from "./wiring/config.js";
import { clearWorkspaceHistory } from "./workspace-history.js";

const scope = z.object({ workspaceId, orgId: orgId.optional() });
export const auditRequest = scope.extend({ memberId, filter: auditFilter });
export const auditExportRequest = auditExport.extend({
  workspaceId,
  orgId,
  memberId,
});
export const approvalAudit = scope.extend({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  at: auditMetadata.shape.at,
  actor: memberId,
  link: auditPermalink.nullable(),
  // The workspace fills in the connection itself, so a caller can't write its name.
  detail: auditApproval.omit({ connection: true }),
  connectionId: connectionId.optional(),
});
export type ApprovalAudit = z.input<typeof approvalAudit>;
export type RecordSetting = (org: OrgId | undefined, actor: MemberId, detail: AuditSetting) => void;

const eventMetadata = auditMetadata.extend({ actor: memberId });
const eventRow = eventMetadata.extend({
  detail: z
    .string()
    .transform((value): unknown => JSON.parse(value))
    .pipe(auditDetail),
});
type Event = z.input<typeof eventMetadata> & { detail: z.input<typeof auditDetail> };
const clearedKey = (org: OrgId | undefined) => `audit:cleared-at:${org ?? ""}`;

/** One SQLite database per Slack workspace. The org column separates hosted installs. */
export class WorkspaceAudit {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly logger: Pick<Logger, "warn">,
    private readonly now: () => number = Date.now,
  ) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY NOT NULL,
      at INTEGER NOT NULL,
      actor TEXT NOT NULL,
      org_id TEXT,
      kind TEXT NOT NULL,
      detail TEXT NOT NULL,
      link TEXT
    )`);
    storage.sql.exec("CREATE INDEX IF NOT EXISTS audit_events_recent ON audit_events (at DESC)");
  }

  setting: RecordSetting = (org, actor, detail) => {
    try {
      this.record(org, { id: crypto.randomUUID(), at: this.now(), actor, detail, link: null });
    } catch (error) {
      this.logger.warn("audit.setting_failed", { kind: detail.kind, code: errorCode(error) });
    }
  };

  record(org: OrgId | undefined, input: Event) {
    const { id, at, actor, link } = eventMetadata.parse(input);
    const detail = auditDetail.parse(input.detail);
    const cutoff = this.now() - auditRetentionMs;
    this.storage.transactionSync(() => {
      const clearedAt = this.storage.kv.get<number>(clearedKey(org));
      if (at > cutoff && (clearedAt === undefined || at > clearedAt))
        this.storage.sql.exec(
          `INSERT INTO audit_events (id, at, actor, org_id, kind, detail, link)
            VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          id,
          at,
          actor,
          org ?? null,
          detail.kind,
          JSON.stringify(detail),
          link,
        );
      this.cleanup(cutoff);
      this.storage.sql.exec(
        `DELETE FROM audit_events WHERE id IN (
        SELECT id FROM audit_events ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?
      )`,
        auditRowLimit,
      );
    });
  }

  has(id: string) {
    return (
      this.storage.sql.exec("SELECT 1 FROM audit_events WHERE id = ?", id).toArray().length > 0
    );
  }

  list(org: OrgId | undefined, filter: Exclude<AuditFilter, "spend">) {
    return eventRow.array().parse(
      this.storage.sql
        .exec(
          `SELECT id, at, actor, detail, link FROM audit_events
        WHERE org_id IS ? AND at > ? AND (? = 'all' OR (kind = 'approval') = ?)
        ORDER BY at DESC, rowid DESC LIMIT ?`,
          org ?? null,
          this.now() - auditRetentionMs,
          filter,
          Number(filter === "approvals"),
          auditRowLimit,
        )
        .toArray(),
    );
  }

  /** One page of an export: events from `from` up to `to`, newest first, after `before`. */
  page(
    org: OrgId | undefined,
    { filter, from, to, before }: z.output<typeof auditExport>,
    limit: number,
  ) {
    if (filter === "spend") return [];
    return eventRow.array().parse(
      this.storage.sql
        .exec(
          `SELECT id, at, actor, detail, link FROM audit_events
        WHERE org_id IS ? AND at > ? AND at >= ? AND at < ?
          AND (? = 'all' OR (kind = 'approval') = ?) AND (at, id) < (?, ?)
        ORDER BY at DESC, id DESC LIMIT ?`,
          org ?? null,
          this.now() - auditRetentionMs,
          from,
          to,
          filter,
          Number(filter === "approvals"),
          before?.at ?? Number.MAX_SAFE_INTEGER,
          before?.id ?? "",
          limit,
        )
        .toArray(),
    );
  }

  cleanup(cutoff = this.now() - auditRetentionMs) {
    this.storage.sql.exec("DELETE FROM audit_events WHERE at <= ?", cutoff);
  }

  clear(org: OrgId | undefined, reinstalledAt?: number) {
    clearWorkspaceHistory(this.storage, clearedKey(org), this.now(), reinstalledAt, (until) => {
      this.storage.sql.exec(
        "DELETE FROM audit_events WHERE org_id IS ? AND at <= ?",
        org ?? null,
        until,
      );
    });
  }
}
