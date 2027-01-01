import { workspaceId } from "@carl/core";
import { z } from "zod";
import {
  agentData,
  dashboardCaller,
  dashboardPost,
  dashboardUnavailable,
  fullMemberRequired,
} from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { loadWorkspaceData } from "./dashboard-settings.js";

const form = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delete"), team: workspaceId, name: z.string().max(200) }),
  z.object({ kind: z.literal("cancel"), team: workspaceId }),
]);

export async function wipePage(request: Request, services: Services) {
  const data = await loadWorkspaceData(request, services, (binding, caller) =>
    binding.wipePreview(caller),
  );
  if (data instanceof Response) return data;
  const { team, notice, result } = data;
  return {
    team,
    notice: result?.role === "member" ? "Only workspace admins can delete workspace data." : notice,
    preview: result?.role === "admin" ? result.preview : undefined,
  };
}

export async function wipeAction(request: Request, services: Services) {
  if (!dashboardPost(request, services))
    return new Response("Invalid request origin", { status: 403 });
  const parsed = form.safeParse(Object.fromEntries((await request.formData()).entries()));
  if (!parsed.success) return { notice: "Type the workspace name to confirm." };
  const { team, ...action } = parsed.data;
  const binding = services.connections;
  if (!binding) return { notice: dashboardUnavailable };
  const scope = await dashboardCaller(request, services, team);
  if (scope instanceof Response) return scope;
  const { caller } = scope;
  if (!caller) return { notice: fullMemberRequired };
  const result = await agentData(() => binding.changeWipe({ ...caller, action }));
  return result ?? { notice: dashboardUnavailable };
}
