import { z } from "zod";
import type { ApiChange } from "./connections-binding.js";
import { plainText } from "./connections.js";
import { agentData, dashboardForm, dashboardUnavailable } from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { loadWorkspaceData } from "./dashboard-settings.js";
import { memberName } from "./skills.js";

export async function apiPage(request: Request, services: Services) {
  const data = await loadWorkspaceData(request, services, async (binding, caller) => {
    const found = await binding.apiTokens(caller);
    if (found.role === "ineligible") return { role: found.role };
    const { role, enabled, tokens } = found;
    const own = tokens.filter((token) => token.memberId === caller.memberId);
    const others = tokens.filter((token) => token.memberId !== caller.memberId);
    const name = await memberName(binding, caller, others.length > 0);
    const row = ({ memberId, ...token }: (typeof tokens)[number]) => ({
      ...token,
      owner: name(memberId),
      expired: token.expiresAt !== null && token.expiresAt <= Date.now(),
    });
    return {
      role,
      api: { admin: role === "admin", enabled, own: own.map(row), others: others.map(row) },
    };
  });
  if (data instanceof Response) return data;
  const { result, ...scope } = data;
  return { ...scope, api: result?.api };
}

const lifetimes = { "30": 30, "90": 90, "365": 365, never: null } as const;
const form = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("create"),
    name: z.string().trim().min(1).max(60),
    expires: z.enum(["30", "90", "365", "never"]).transform((days) => lifetimes[days]),
  }),
  z.object({ kind: z.literal("revoke"), id: z.string().max(16), confirm: z.literal("yes") }),
  z.object({
    kind: z.literal("access"),
    enabled: z.enum(["on", "off"]).transform((value) => value === "on"),
  }),
]);

function requestedChange(fields: z.output<typeof form>): ApiChange {
  if (fields.kind === "create")
    return { kind: fields.kind, name: fields.name, expiresInDays: fields.expires };
  return fields.kind === "revoke" ? { kind: fields.kind, id: fields.id } : fields;
}

interface ApiActionResult {
  readonly notice: string;
  /** A new token, for this one answer. It is never stored or put in a URL. */
  readonly token?: string;
}

export async function apiAction(
  request: Request,
  services: Services,
): Promise<Response | ApiActionResult> {
  const posted = await dashboardForm(
    request,
    services,
    form,
    "Check the token's name and try again.",
  );
  if (posted instanceof Response || !posted.binding) return posted;
  const { binding, caller, fields } = posted;
  const change = requestedChange(fields);
  const result = await agentData(() => binding.changeApiTokens({ ...caller, change }));
  if (!result) return { notice: dashboardUnavailable };
  const { notice, token } = result;
  return { notice: plainText(notice), ...(token && { token }) };
}
