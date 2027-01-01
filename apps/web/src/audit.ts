import {
  auditExportLimit,
  auditFilter,
  auditRetentionMs,
  auditRow,
  csvLine,
  formatUsd,
  mcpPresets,
} from "@carl/core";
import type { AuditCursor, AuditRow } from "@carl/core";
import { modelName } from "@carl/slack";
import { z } from "zod";
import { agentData, dashboardCaller, dashboardUnavailable } from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { loadWorkspaceData } from "./dashboard-settings.js";

type Detail = AuditRow["detail"];
type Directory = ReadonlyMap<string, string>;

function connectionName(connection: Extract<Detail, { kind: "connection" }>["connection"]) {
  return connection.preset ? mcpPresets[connection.preset].name : connection.id;
}

/** A private or custom connection has no preset, so only its ID is shown. */
function approvalConnection({ id, preset }: Extract<Detail, { kind: "connection" }>["connection"]) {
  return preset ? mcpPresets[preset].name : `connection ${id}`;
}

function description({ actor, detail }: AuditRow, members: Directory, channels: Directory) {
  const who = actor ? (members.get(actor) ?? actor) : "Carl";
  switch (detail.kind) {
    case "approval": {
      const action = detail.decision === "approve" ? "approved" : "rejected";
      const channel = channels.get(detail.channelId);
      const where = channel
        ? `#${channel}`
        : detail.channelId.startsWith("D")
          ? "a direct message"
          : `channel ${detail.channelId}`;
      const on = detail.connection ? ` on ${approvalConnection(detail.connection)}` : "";
      const times = detail.count ? ` (${String(detail.count)} calls)` : "";
      return `${who} ${action} ${detail.tool ?? "a tool call"}${times}${on} in ${where}.`;
    }
    case "model":
      return `${who} set the default model to ${modelName(detail.model)}.`;
    case "model_key":
      return `${who} ${detail.action} the model key for ${detail.provider}.`;
    case "always_allow_button":
      return `${who} ${detail.shown ? "showed" : "hid"} the Always allow button.`;
    case "brand_kit":
      return `${who} ${detail.cleared ? "removed" : "edited"} the brand kit.`;
    case "instructions":
      return `${who} ${detail.cleared ? "cleared" : "edited"} the workspace instructions.`;
    case "ai_mode":
      return `${who} switched to ${detail.mode === "own" ? "the workspace’s own key" : "Carl’s credits"}.`;
    case "member_limit": {
      const member = members.get(detail.memberId) ?? detail.memberId;
      return detail.limit === null
        ? `${who} removed the spend limit override for ${member}.`
        : `${who} set the monthly spend limit for ${member} to ${formatUsd(detail.limit)}.`;
    }
    case "default_limit": {
      const { setting } = detail;
      if (setting.kind === "limit")
        return `${who} set the default monthly spend limit to ${formatUsd(setting.amount)}.`;
      return setting.kind === "none"
        ? `${who} turned off the default monthly spend limit.`
        : `${who} restored the configured default spend limit.`;
    }
    case "member_access":
      return detail.chosen === null
        ? `${who} let everyone in the workspace use Carl.`
        : `${who} limited Carl to admins and ${String(detail.chosen)} chosen members.`;
    case "connection": {
      const name = connectionName(detail.connection);
      if (detail.action === "reconnected") {
        const used = `A sign-in link ${who} requested was used to reconnect the ${name} connection.`;
        if (!detail.reset) return used;
        const { tools, count } = detail.reset;
        const more = count > tools.length ? ` and ${String(count - tools.length)} more` : "";
        return `${used} Reset to Ask: ${tools.join(", ")}${more}.`;
      }
      if (detail.action === "read_only")
        return `${who} made the ${name} connection read only for other members.`;
      if (detail.action === "read_write")
        return `${who} let other members make changes with the ${name} connection.`;
      return detail.action === "changed"
        ? `${who} changed the sign-in app for the ${name} connection.`
        : `${who} ${detail.action} the ${name} connection.`;
    }
    case "tool_policy": {
      const policy = { off: "Off", ask: "Ask", auto: "Auto", always: "Always allow" };
      if (detail.policyReason)
        return `${who} restored default access for ${detail.tool ?? "a tool"} in ${connectionName(detail.connection)}. The tool ${detail.policyReason}.`;
      return `${who} set ${detail.tool ?? "a tool"} in ${connectionName(detail.connection)} to ${policy[detail.policy]}.`;
    }
    case "schedule": {
      const actions = {
        created: "created",
        changed: "changed",
        paused: "paused",
        resumed: "resumed",
        deleted: "deleted",
        webhook_created: "created the webhook for",
        webhook_rotated: "rotated the webhook secret for",
        handover_offered: "offered to hand over",
        handover_accepted: "accepted ownership of",
        handover_declined: "declined ownership of",
        handover_cancelled: "cancelled the handover of",
        webhook_removed: "removed the webhook for",
      };
      return `${who} ${actions[detail.action]} scheduled task ${detail.id}.`;
    }
    case "skill":
      return `${who} ${detail.action} the workspace skill ${detail.name}.`;
    case "api_token": {
      const owner = members.get(detail.memberId) ?? detail.memberId;
      const whose = detail.memberId === actor ? "" : ` of ${owner}`;
      return `${who} ${detail.action} API token ${detail.id}${whose}.`;
    }
    case "api_access":
      return `${who} turned API access ${detail.enabled ? "on" : "off"}.`;
    case "page": {
      const actions = {
        published: "published page",
        updated: "updated page",
        restored: "went back to an earlier version of page",
        shared_workspace: "opened to the whole workspace the page",
        shared_public: "opened to anyone with the link the page",
        stopped_public: "ended public access to page",
        made_private: "closed to everyone but its owner the page",
        deleted: "deleted page",
      };
      return `${who} ${actions[detail.action]} ${detail.id}.`;
    }
    case "public_pages":
      return `${who} turned public page links ${detail.enabled ? "on" : "off"}.`;
    case "learning_channels":
      return `${who} updated the channels Carl learns from (${String(detail.count)} selected).`;
    case "fact_forgotten":
      return `${who} forgot fact #${String(detail.id)}.`;
    case "audit_export":
      return `${who} exported the activity log.`;
    case "wipe":
      return detail.action === "requested"
        ? `${who} asked to delete all workspace data.`
        : `${who} cancelled the deletion of workspace data.`;
    case "settled": {
      const kind = { model: "model use", sandbox: "sandbox time", tool: "tool use" };
      return detail.spendKind === null
        ? `${who} spent ${formatUsd(detail.amount)} on a task.`
        : `${who} used ${formatUsd(detail.amount)} for ${kind[detail.spendKind]}.`;
    }
    case "topup":
      return `${formatUsd(detail.amount)} added to the organization’s credits.`;
  }
}

export async function auditPage(request: Request, services: Services) {
  const filter = auditFilter.safeParse(new URL(request.url).searchParams.get("type")).data ?? "all";
  const data = await loadWorkspaceData(request, services, async (binding, caller) => {
    const result = await binding.audit({ ...caller, filter });
    if (result.role !== "admin") return { role: result.role };
    const entries = auditRow.array().parse(result.rows);
    const [members, channels] = await Promise.all([
      entries.some(({ actor }) => actor !== null)
        ? agentData(() => binding.directory({ ...caller, kind: "members" }))
        : undefined,
      entries.some(({ detail }) => detail.kind === "approval")
        ? agentData(() => binding.directory({ ...caller, kind: "channels" }))
        : undefined,
    ]);
    const memberNames = new Map(members?.names.map(({ id, name }) => [id, name]));
    const channelNames = new Map(channels?.names.map(({ id, name }) => [id, name]));
    return {
      role: result.role,
      rows: entries.map((entry) => ({
        id: entry.id,
        at: entry.at,
        link: entry.link,
        summary: description(entry, memberNames, channelNames),
      })),
    };
  });
  if (data instanceof Response) return data;
  const { team, notice, result } = data;
  return {
    team,
    filter,
    days: exportDays(),
    notice: result?.role === "member" ? "Only workspace admins can view the activity log." : notice,
    rows: result?.rows,
  };
}

interface Columns {
  readonly action: string;
  readonly target?: string;
  readonly tool?: string | null;
  readonly connection?: string | undefined;
}

/** The machine-readable columns of one row. What a row doesn't have stays empty. */
function columns({ detail }: AuditRow, members: Directory, channels: Directory): Columns {
  const member = (id: string) => members.get(id) ?? id;
  switch (detail.kind) {
    case "approval":
      return {
        action: `approval.${detail.decision}`,
        target: channels.get(detail.channelId) ?? detail.channelId,
        tool: detail.tool,
        connection: detail.connection && approvalConnection(detail.connection),
      };
    case "connection":
      return {
        action: `connection.${detail.action}`,
        connection: connectionName(detail.connection),
      };
    case "tool_policy":
      return {
        action: `tool_policy.${detail.policy}`,
        tool: detail.tool,
        connection: connectionName(detail.connection),
      };
    case "schedule":
      return { action: `schedule.${detail.action}`, target: detail.id };
    case "page":
      return { action: `page.${detail.action}`, target: detail.id };
    case "skill":
      return { action: `skill.${detail.action}`, target: detail.name };
    case "member_limit":
      return { action: detail.kind, target: member(detail.memberId) };
    case "model":
      return { action: detail.kind, target: modelName(detail.model) };
    case "model_key":
      return { action: `model_key.${detail.action}`, target: detail.provider };
    case "fact_forgotten":
      return { action: detail.kind, target: String(detail.id) };
    case "wipe":
      return { action: `wipe.${detail.action}` };
    default:
      return { action: detail.kind };
  }
}

const csvHeader = [
  "Time (UTC)",
  "Actor ID",
  "Actor",
  "Action",
  "Target",
  "Tool",
  "Connection",
  "Description",
  "Slack link",
];

function csvRow(row: AuditRow, members: Directory, channels: Directory) {
  const { action, target, tool, connection } = columns(row, members, channels);
  return csvLine([
    new Date(row.at).toISOString(),
    row.actor,
    row.actor && (members.get(row.actor) ?? null),
    action,
    target ?? null,
    tool ?? null,
    connection ?? null,
    description(row, members, channels),
    row.link,
  ]);
}

const day = z.iso.date();
const dayMs = 86_400_000;
/** The first and last day an export form offers: the 90 days the log keeps. */
function exportDays(now = Date.now()) {
  const iso = (at: number) => new Date(at).toISOString().slice(0, 10);
  return { from: iso(now - auditRetentionMs), to: iso(now) };
}

/**
 * The activity log from one UTC day to another, as a CSV download. Pages are read from the agent
 * as the browser takes them, and the file stops at `auditExportLimit` rows.
 */
export async function auditCsv(request: Request, services: Services) {
  const params = new URL(request.url).searchParams;
  const filter = auditFilter.safeParse(params.get("type")).data ?? "all";
  const from = day.safeParse(params.get("from"));
  const to = day.safeParse(params.get("to"));
  if (!from.success || !to.success || from.data > to.data)
    return new Response("Choose a first and last day, like 2026-12-31", { status: 400 });
  const scope = await dashboardCaller(request, services);
  if (scope instanceof Response) return scope;
  const binding = services.connections;
  const { caller } = scope;
  if (!binding || !caller) return new Response(dashboardUnavailable, { status: 503 });

  const range = { filter, from: Date.parse(from.data), to: Date.parse(to.data) + dayMs };
  const page = (before?: AuditCursor) =>
    binding.auditExport({ ...caller, query: { ...range, ...(before && { before }) } });
  const first = await agentData(() => page());
  if (!first) return new Response(dashboardUnavailable, { status: 503 });
  if (first.role !== "admin")
    return new Response("Only workspace admins can export the activity log.", { status: 403 });

  const names = async (kind: "members" | "channels") => {
    const list = await agentData(() => binding.directory({ ...caller, kind }));
    return new Map(list?.names.map(({ id, name }) => [id, name]));
  };
  const [members, channels] = await Promise.all([names("members"), names("channels")]);
  const encoder = new TextEncoder();
  let current: typeof first | undefined = first;
  let next: AuditCursor | undefined;
  let written = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Excel uses the UTF-8 byte order mark to recognize the encoding.
      controller.enqueue(encoder.encode(`\uFEFF${csvLine(csvHeader)}`));
    },
    async pull(controller) {
      const found: Awaited<ReturnType<typeof page>> = current ?? (await page(next));
      current = undefined;
      // Access can end in the middle of a long export. Fail the download, not just the rows.
      if (found.role !== "admin") throw new Error("Export access ended");
      const rows = auditRow
        .array()
        .parse(found.rows)
        .slice(0, auditExportLimit - written);
      written += rows.length;
      next = found.next;
      const lines = rows.map((row) => csvRow(row, members, channels));
      if (next && written >= auditExportLimit) {
        lines.push(
          csvLine([`Stopped at ${String(auditExportLimit)} rows. Choose fewer days for the rest.`]),
        );
      }
      if (lines.length) controller.enqueue(encoder.encode(lines.join("")));
      if (!next || written >= auditExportLimit) controller.close();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="carl-activity-${from.data}-to-${to.data}.csv"`,
    },
  });
}
