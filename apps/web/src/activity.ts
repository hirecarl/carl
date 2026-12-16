import { taskCharges } from "@carl/billing";
import type { ActivityRow } from "./connections-binding.js";
import { agentData } from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { loadWorkspaceData } from "./dashboard-settings.js";

function title({ kind, channelId, prompt }: ActivityRow, names: ReadonlyMap<string, string>) {
  if (kind === "schedule") return prompt ?? "Scheduled task";
  if (kind === "test") return "Test run of a scheduled task";
  if (channelId.startsWith("D")) return "You messaged Carl";
  const name = names.get(channelId);
  // Private, shared and archived channels aren't in the directory, and it can be unavailable.
  return name ? `You asked in #${name}` : "You asked in a channel";
}

export async function activityPage(request: Request, services: Services) {
  const data = await loadWorkspaceData(request, services, async (binding, caller) => {
    const result = await binding.activity(caller);
    if (result.role === "ineligible") return result;
    const [directory, charges] = await Promise.all([
      result.rows.length
        ? agentData(() => binding.directory({ ...caller, kind: "channels" }))
        : undefined,
      taskCharges(
        services.db,
        caller.orgId,
        result.rows.map(({ taskId }) => taskId),
      ),
    ]);
    const names = new Map(directory?.names.map(({ id, name }) => [id, name]));
    const rows = result.rows.map((row) => ({
      taskId: row.taskId,
      status: row.status,
      title: title(row, names),
      link: row.link?.startsWith("https://") ? row.link : null,
      tool: row.tool,
      connection: row.connection,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
      cost: charges.get(row.taskId),
    }));
    return { role: result.role, rows, canAudit: result.canAudit };
  });
  if (data instanceof Response) return data;
  const { result, ...scope } = data;
  return {
    ...scope,
    rows: result?.role !== "ineligible" ? result?.rows : undefined,
    canAudit: result?.role !== "ineligible" && result?.canAudit,
  };
}
