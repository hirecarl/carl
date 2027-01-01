import { auditFilter, auditRow, formatUsd, mcpPresets } from "@carl/core";
import type { AuditRow } from "@carl/core";
import { modelName } from "@carl/slack";
import { agentData } from "./dashboard-session.js";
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
    case "learning_channels":
      return `${who} updated the channels Carl learns from (${String(detail.count)} selected).`;
    case "fact_forgotten":
      return `${who} forgot fact #${String(detail.id)}.`;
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
    notice: result?.role === "member" ? "Only workspace admins can view the activity log." : notice,
    rows: result?.rows,
  };
}
