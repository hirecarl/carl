import {
  auditPermalink,
  auditRetentionMs,
  auditRowLimit,
  createLogger,
  memberId,
  orgId,
} from "@carl/core";
import { getAgentByName } from "agents";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { WorkspaceAudit } from "../src/workspace-audit.js";

it("accepts Slack thread permalinks and drops URL parameters", () => {
  const link = "https://example.slack.com/archives/CONE/p123";
  expect(auditPermalink.parse(`${link}?thread_ts=123&cid=CONE`)).toBe(link);
  expect(auditPermalink.safeParse("invalid").success).toBe(false);
  expect(auditPermalink.safeParse("https://example.test/archives/CONE/p123").success).toBe(false);
});

it("keeps the latest 1,000 audit events for up to 90 days and strips extra fields", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_AUDIT_RETENTION");
  await runInDurableObject(stub, (_agent, { storage }) => {
    let now = auditRetentionMs + 10_000;
    const audit = new WorkspaceAudit(storage, { warn: vi.fn() }, () => now);
    const actor = memberId.parse("U_AUDIT");
    const org = orgId.parse("audit-org");
    const detail = { kind: "instructions", cleared: false, text: "Private instructions" } as const;

    audit.record(org, { id: "old", at: now - auditRetentionMs + 1, actor, detail, link: null });
    expect(audit.list(org, "all")).toMatchObject([{ detail: { kind: "instructions" } }]);
    expect(JSON.stringify(audit.list(org, "all"))).not.toContain(detail.text);
    now += 1;
    expect(audit.list(org, "all")).toEqual([]);

    for (let i = 0; i <= auditRowLimit; i++)
      audit.record(org, { id: String(i), at: now, actor, detail, link: null });
    expect(audit.list(org, "settings")).toHaveLength(auditRowLimit);
    expect(audit.list(org, "all")[0]?.id).toBe(String(auditRowLimit));
    expect(audit.list(org, "approvals")).toEqual([]);
    expect(audit.list(orgId.parse("other-org"), "all")).toEqual([]);
    expect(
      storage.sql.exec("SELECT id FROM audit_events WHERE id IN ('old', '0')").toArray(),
    ).toEqual([]);

    const otherOrg = orgId.parse("audit-other-org");
    audit.record(otherOrg, { id: "other", at: now, actor, detail, link: null });
    audit.clear(org);
    audit.record(org, { id: "late", at: now, actor, detail, link: null });
    expect(audit.list(org, "all")).toEqual([]);
    expect(audit.list(otherOrg, "all").map(({ id }) => id)).toEqual(["other"]);
    now += 1;
    audit.record(org, { id: "new", at: now, actor, detail, link: null });
    audit.record(org, { id: "new", at: now, actor, detail, link: null });
    expect(audit.list(org, "all").map(({ id }) => id)).toEqual(["new"]);
  });
});

it("logs the code when a setting audit write fails without logging the error message", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_AUDIT_ERROR");
  await runInDurableObject(stub, (_agent, { storage }) => {
    const lines: string[] = [];
    const audit = new WorkspaceAudit(
      storage,
      createLogger((line) => lines.push(line)),
    );
    storage.sql.exec(`CREATE TRIGGER audit_write_fails BEFORE INSERT ON audit_events
      BEGIN SELECT RAISE(FAIL, 'Private database error'); END`);

    audit.setting(undefined, memberId.parse("U_AUDIT"), { kind: "instructions", cleared: false });

    expect(audit.list(undefined, "settings")).toEqual([]);
    expect(lines).toEqual([
      '{"level":"warn","event":"audit.setting_failed","fields":{"kind":"instructions","code":"upstream"}}',
    ]);
  });
});
