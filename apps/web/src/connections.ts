import { connectionId, mcpOwnApp, mcpPreset, mcpPresets, workspaceId } from "@carl/core";
import type { McpPreset, MemberRole } from "@carl/core";
import { redirect } from "react-router";
import { z } from "zod";
import type { Action } from "./connections-binding.js";
import {
  agentData,
  dashboardCaller,
  dashboardPost,
  dashboardUnavailable,
  fullMemberRequired,
} from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";

const outcome = z.object({
  team: workspaceId.optional(),
  connected: connectionId.optional(),
  failed: connectionId.optional(),
  /** Set after a connection's own page disconnects it. */
  disconnected: z.literal("1").optional().catch(undefined),
  /** A short code for why a sign-in failed, never provider text. */
  reference: z
    .string()
    .regex(/^[a-z0-9_.:/-]{1,64}$/i)
    .optional()
    .catch(undefined),
});
const form = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("connect"),
    target: z.union([mcpPreset, z.url({ protocol: /^https$/ }).max(2_048)]),
    private: z.literal("on").optional(),
  }),
  mcpOwnApp.extend({
    intent: z.literal("connect-own-app"),
    target: z.url({ protocol: /^https$/ }).max(2_048),
    private: z.literal("on").optional(),
  }),
  z.object({
    intent: z.literal("connect-api"),
    target: z.url({ protocol: /^https$/ }).max(2_048),
    name: z.string().trim().max(32),
    private: z.literal("on").optional(),
  }),
  z.object({ intent: z.enum(["reconnect", "enable", "disable"]), id: connectionId }),
  z.object({ intent: z.literal("members"), id: connectionId, level: z.enum(["read", "write"]) }),
  z.object({ intent: z.literal("disconnect"), id: connectionId, confirm: z.literal("yes") }),
  z.object({
    intent: z.enum(["allow", "deny", "ask"]),
    id: connectionId,
    tool: z.string().min(1).max(128),
  }),
]);

/** Carl's replies are written for Slack. On the web they are plain text. */
export function plainText(slack: string) {
  return slack
    .replaceAll("`", "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

const presetCatalog = mcpPreset.options.map((preset) => ({
  preset,
  name: mcpPresets[preset].name,
  capabilities: mcpPresets[preset].capabilities,
  auth: mcpPresets[preset].auth,
  private: mcpPresets[preset].private ?? false,
}));

/**
 * Each preset, and whether this member may connect it: an admin any preset, any full member a
 * personal one such as Gmail, for themselves. Never one this deployment can't sign in to.
 */
function presetsFor(role: MemberRole, notSetUp: readonly McpPreset[]) {
  return presetCatalog.map((preset) => ({
    ...preset,
    connectable:
      (role === "admin" || (role === "member" && preset.private)) &&
      !notSetUp.includes(preset.preset),
  }));
}

export async function connectionsPage(request: Request, services: Services) {
  const params = new URL(request.url).searchParams;
  const { connected, failed, reference, disconnected } =
    outcome.safeParse(Object.fromEntries(params)).data ?? {};
  const context = await dashboardCaller(request, services);
  if (context instanceof Response) return context;
  const { caller, team } = context;
  const binding = services.connections;
  const listed = binding && caller && (await agentData(() => binding.list(caller)));
  if (!listed)
    return {
      team,
      query: "",
      available: !team,
      presets: [],
      role: "ineligible" as const,
      connections: [],
      notSetUp: Array<McpPreset>(),
      ownAppRedirectUrl: undefined,
      connected: undefined,
      failed: undefined,
      reference: undefined,
      disconnected: false,
    };
  const query = (params.get("q") ?? "").trim().slice(0, 100);
  const matches = (...values: string[]) =>
    values.some((value) => value.toLowerCase().includes(query.toLowerCase()));
  const named = (id?: string) => listed.connections.find((row) => row.id === id)?.name;
  return {
    team,
    query,
    available: true,
    presets: presetsFor(listed.role, listed.notSetUp).filter(({ name, capabilities }) =>
      matches(name, capabilities),
    ),
    role: listed.role,
    connections: listed.connections
      .filter(({ name, host, preset }) =>
        matches(name, host, preset ? mcpPresets[preset].capabilities : ""),
      )
      .toSorted((a, b) => Number(b.status === "active") - Number(a.status === "active")),
    notSetUp: listed.notSetUp,
    ownAppRedirectUrl: listed.role === "admin" ? listed.ownAppRedirectUrl : undefined,
    connected: listed.connections.some((row) => row.id === connected && row.status === "active")
      ? named(connected)
      : undefined,
    failed: named(failed),
    reference: named(failed) ? reference : undefined,
    disconnected: disconnected === "1",
  };
}

/** The service a connection's host belongs to, for its logo. */
function presetAt(host?: string) {
  return mcpPreset.options.find((preset) => new URL(mcpPresets[preset].url).host === host);
}

export async function connectionPage(request: Request, services: Services, id: string) {
  const context = await dashboardCaller(request, services);
  if (context instanceof Response) return context;
  const { team, caller } = context;
  const none = { team, role: "ineligible" as const, connection: undefined, preset: undefined };
  if (!caller) return { ...none, notice: team ? fullMemberRequired : "Add Carl to Slack first." };
  if (!connectionId.safeParse(id).success) return { ...none, notice: "Connection not found." };
  const binding = services.connections;
  const result = binding && (await agentData(() => binding.detail({ ...caller, id })));
  if (!result) return { ...none, notice: dashboardUnavailable };
  return {
    team,
    ...result,
    preset: presetAt(result.connection?.host),
    notice: result.role === "ineligible" ? fullMemberRequired : undefined,
  };
}

export async function connectionsAction(request: Request, services: Services) {
  if (!dashboardPost(request, services)) {
    return new Response("Invalid request origin", { status: 403 });
  }
  const input = await agentData(async () => Object.fromEntries(await request.formData()));
  const fields = form.and(z.object({ team: workspaceId })).safeParse(input);
  if (!fields.success) return { notice: "Check the connection details and try again." };
  const data = fields.data;
  const context = await dashboardCaller(request, services, data.team);
  if (context instanceof Response) return context;
  const { caller } = context;
  const binding = services.connections;
  if (!binding) return { notice: dashboardUnavailable };
  if (!caller) return { notice: fullMemberRequired };
  const action = connectionChange(data);
  const result = await agentData(() => binding.run({ ...caller, action }));
  if (!result) return { notice: dashboardUnavailable };
  if (result.kind === "redirect") return redirect(result.url, 303);
  // A removed connection has no page left, so go back to the list.
  if (action.kind === "disconnect") {
    const detail = await agentData(() => binding.detail({ ...caller, id: action.id }));
    if (detail && detail.role !== "ineligible" && !detail.connection) {
      const list = new URLSearchParams({ team: data.team, disconnected: "1" });
      return redirect(`/app/connections?${list.toString()}`, 303);
    }
  }
  return { notice: plainText(result.text) };
}

function connectionChange(data: z.output<typeof form>): Action {
  if (data.intent === "connect-own-app") {
    const { clientId, clientSecret, scopes, target } = data;
    return {
      kind: data.intent,
      target,
      private: data.private === "on",
      app: { clientId, clientSecret, scopes },
    };
  }
  if (data.intent === "connect-api") {
    const { intent: kind, target, name } = data;
    return { kind, target, private: data.private === "on", ...(name && { name }) };
  }
  if (data.intent === "connect")
    return { kind: data.intent, target: data.target, private: data.private === "on" };
  if (data.intent === "members") return { kind: data.intent, id: data.id, level: data.level };
  return "tool" in data
    ? { kind: data.intent, id: data.id, tool: data.tool }
    : { kind: data.intent, id: data.id };
}
