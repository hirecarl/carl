import { memberId } from "./ids.js";
import { mcpPreset } from "./mcp/presets.js";
import { microUsd } from "./money.js";
import { pageId } from "./pages.js";
import { skillName } from "./skills/skill.js";
import { z } from "zod";

export const auditFilter = z.enum(["all", "approvals", "settings", "spend"]);
export type AuditFilter = z.infer<typeof auditFilter>;

export const auditRetentionMs = 90 * 86_400_000;
export const auditRowLimit = 1_000;
/** The most rows one CSV export holds, and how many the dashboard reads at a time. */
export const auditExportLimit = 10_000;
export const auditExportPageSize = 500;

/** Where the next page of an export starts: rows older than this one. */
export const auditCursor = z.object({ at: z.int().nonnegative(), id: z.string().min(1).max(600) });
export type AuditCursor = z.infer<typeof auditCursor>;

/** `from` is the first millisecond included, `to` the first one left out. */
export const auditExport = z.object({
  filter: auditFilter,
  from: z.int().nonnegative(),
  to: z.int().nonnegative(),
  before: auditCursor.optional(),
});

const amount = z.int().nonnegative().transform(microUsd);
const identifier = z
  .string()
  .max(250)
  .regex(/^[\w./:-]+$/);
const toolName = identifier.nullable();
const connection = z.object({
  id: z
    .string()
    .max(40)
    .regex(/^[\w-]+$/),
  preset: mcpPreset.nullable(),
});

export const auditApproval = z.object({
  kind: z.literal("approval"),
  decision: z.enum(["approve", "reject"]),
  tool: toolName,
  channelId: identifier,
  /** The connection that acted. Absent for Carl's own tools and in older entries. */
  connection: connection.optional(),
  /** How many calls one decision covered, when more than one. */
  count: z.int().min(2).optional(),
});

export const auditSetting = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("model"),
    model: z.object({
      provider: z.enum(["anthropic", "bedrock", "openai", "google", "openrouter"]),
      id: identifier,
    }),
  }),
  z.object({
    kind: z.literal("model_key"),
    action: z.enum(["saved", "removed"]),
    provider: z.enum(["anthropic", "openai", "google", "openrouter"]),
  }),
  z.object({ kind: z.literal("always_allow_button"), shown: z.boolean() }),
  z.object({ kind: z.literal("instructions"), cleared: z.boolean() }),
  z.object({ kind: z.literal("brand_kit"), cleared: z.boolean() }),
  z.object({ kind: z.literal("ai_mode"), mode: z.enum(["credits", "own"]) }),
  z.object({
    kind: z.literal("default_limit"),
    setting: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("limit"), amount }),
      z.object({ kind: z.literal("none") }),
      z.object({ kind: z.literal("inherit") }),
    ]),
  }),
  z.object({ kind: z.literal("member_limit"), memberId, limit: amount.nullable() }),
  /** Who may use Carl: everyone, or the admins and this many chosen members. */
  z.object({ kind: z.literal("member_access"), chosen: z.int().nonnegative().nullable() }),
  z.object({
    kind: z.literal("connection"),
    action: z.enum([
      "added",
      "removed",
      "enabled",
      "disabled",
      "changed",
      "reconnected",
      // What other members may do with a shared connection (ADR 0058).
      "read_only",
      "read_write",
    ]),
    connection,
    /** The tools a reconnect set back to Ask: the first names, and how many there were. */
    reset: z.object({ tools: z.array(identifier).max(20), count: z.int().positive() }).optional(),
  }),
  z.object({
    kind: z.literal("tool_policy"),
    connection,
    tool: toolName,
    policy: z.enum(["off", "ask", "auto", "always"]),
    policyReason: z
      .literal("now runs without asking, because it is a curated read tool")
      .optional(),
  }),
  z.object({
    kind: z.literal("schedule"),
    action: z.enum([
      "created",
      "changed",
      "paused",
      "resumed",
      "deleted",
      "webhook_created",
      "webhook_rotated",
      "handover_offered",
      "handover_accepted",
      "handover_declined",
      "handover_cancelled",
      "webhook_removed",
    ]),
    id: z.string().regex(/^[a-z2-7]{6}$/),
  }),
  z.object({
    kind: z.literal("skill"),
    action: z.enum(["added", "changed", "deleted", "proposed", "approved", "rejected"]),
    name: skillName,
  }),
  z.object({
    kind: z.literal("api_token"),
    action: z.enum(["created", "revoked"]),
    id: z.string().regex(/^[a-z2-7]{6}$/),
    memberId,
  }),
  z.object({ kind: z.literal("api_access"), enabled: z.boolean() }),
  z.object({
    kind: z.literal("page"),
    action: z.enum([
      "published",
      "updated",
      "restored",
      "shared_workspace",
      "shared_public",
      "stopped_public",
      "made_private",
      "deleted",
    ]),
    id: pageId,
  }),
  z.object({ kind: z.literal("public_pages"), enabled: z.boolean() }),
  z.object({ kind: z.literal("learning_channels"), count: z.int().nonnegative() }),
  z.object({ kind: z.literal("fact_forgotten"), id: z.int().positive() }),
  z.object({
    kind: z.literal("audit_export"),
    filter: auditFilter,
    from: z.int().nonnegative(),
    to: z.int().nonnegative(),
  }),
  z.object({ kind: z.literal("wipe"), action: z.enum(["requested", "cancelled"]) }),
]);

export type AuditSetting = z.input<typeof auditSetting>;

export function auditToolName(name: string) {
  return identifier.safeParse(name).data ?? null;
}

export const auditPermalink = z
  .url({ protocol: /^https$/, hostname: /^(?:[\w-]+\.)*slack\.com$/ })
  .transform((value, ctx) => {
    const { origin, pathname, username, password, port } = new URL(value);
    if (username || password || port || !/^\/archives\/[\w-]+\/p\d+$/.test(pathname)) {
      ctx.addIssue({ code: "custom", message: "Expected a Slack thread permalink" });
      return z.NEVER;
    }
    return origin + pathname;
  });

export const auditDetail = z.union([auditApproval, auditSetting]);
export const auditMetadata = z.object({
  id: z.string().min(1),
  at: z.int().nonnegative(),
  actor: memberId.nullable(),
  link: auditPermalink.nullable(),
});
export const auditRow = auditMetadata.extend({
  detail: z.union([
    auditDetail,
    z.object({
      kind: z.literal("settled"),
      spendKind: z.enum(["model", "sandbox", "tool"]).nullable(),
      amount,
    }),
    z.object({ kind: z.literal("topup"), amount }),
  ]),
});

export type AuditRow = z.output<typeof auditRow>;
