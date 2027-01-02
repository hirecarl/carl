import { z } from "zod";
import type { PageChange } from "./connections-binding.js";
import { agentData, dashboardForm, dashboardUnavailable } from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { loadWorkspaceData } from "./dashboard-settings.js";
import { memberName } from "./skills.js";

export async function pagesPage(request: Request, services: Services) {
  const data = await loadWorkspaceData(request, services, async (binding, caller) => {
    const found = await binding.pages(caller);
    if (found.role === "ineligible" || !found.overview) return { role: found.role };
    const { role, overview } = found;
    const name = await memberName(
      binding,
      caller,
      overview.pages.some((page) => !page.own),
    );
    return {
      role,
      overview: {
        admin: role === "admin",
        publicLinks: overview.publicLinks,
        pages: overview.pages.map((page) => ({ ...page, owner: name(page.owner) })),
      },
    };
  });
  if (data instanceof Response) return data;
  const { result, notice, team } = data;
  return {
    team,
    notice: result && !result.overview ? "Pages aren't set up for Carl yet." : notice,
    overview: result?.overview,
  };
}

const id = z.string().max(16);
const form = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delete"), id, confirm: z.literal("yes") }),
  z.object({ kind: z.enum(["stop_public", "make_private"]), id }),
  z.object({
    kind: z.literal("public"),
    enabled: z.enum(["on", "off"]).transform((value) => value === "on"),
  }),
]);

export async function pagesAction(request: Request, services: Services) {
  const posted = await dashboardForm(request, services, form, "Choose a page and try again.");
  if (posted instanceof Response || !posted.binding) return posted;
  const { binding, caller, fields } = posted;
  const change: PageChange =
    fields.kind === "public" ? fields : { kind: fields.kind, id: fields.id };
  const result = await agentData(() => binding.changePages({ ...caller, change }));
  return result ?? { notice: dashboardUnavailable };
}
