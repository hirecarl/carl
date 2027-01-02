import { WORKSPACE_INSTRUCTIONS_LIMIT, brandLimits, memberId, workspaceId } from "@carl/core";
import { MAX_LEARNING_CHANNELS } from "@carl/slack";
import { z } from "zod";
import {
  agentData,
  dashboardCaller,
  dashboardPost,
  dashboardUnavailable,
  fullMemberRequired,
} from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { learnedSearchLimit } from "./connections-binding.js";
import type { Caller, ConnectionsBinding, LearnedFacts } from "./connections-binding.js";
import type { MemberRole } from "@carl/core";

const provider = z.enum(["anthropic", "openai", "google", "openrouter"]);
const confirm = z.literal("yes");
const amount = z.string().max(24);
const factId = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().positive());
const query = z.string().max(learnedSearchLimit).trim();
const setting = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("always-allow"),
    shown: z.enum(["yes", "no"]).transform((value) => value === "yes"),
  }),
  z.object({
    kind: z.literal("member-access"),
    mode: z.enum(["everyone", "chosen"]),
    members: z.array(memberId).max(100),
  }),
  z
    .object({
      kind: z.literal("brand-kit"),
      colors: z.string().max(100),
      font: z.string().max(200),
      tone: z.string().max(2_000),
      logo: z.instanceof(File).optional(),
      removeLogo: z.literal("yes").optional(),
    })
    .transform(async ({ kind, logo, removeLogo, ...text }) => ({
      kind,
      text,
      logo: removeLogo
        ? ("remove" as const)
        : // A form sends an empty file when none was chosen.
          logo?.size
          ? new Uint8Array(await logo.slice(0, brandLimits.logoBytes + 1).arrayBuffer())
          : undefined,
    })),
  z.object({
    kind: z.literal("instructions"),
    text: z.string().trim().max(WORKSPACE_INSTRUCTIONS_LIMIT),
  }),
  z.object({ kind: z.literal("model"), value: z.string().min(1).max(250) }),
  z.object({ kind: z.literal("mode"), mode: z.enum(["credits", "own"]) }),
  z.object({ kind: z.literal("save-key"), provider, key: z.string().max(512) }),
  z.object({ kind: z.literal("remove-key"), provider, confirm }),
  z.object({
    kind: z.literal("delete-fact"),
    channelId: z.string().min(1).max(32),
    id: factId,
    confirm,
  }),
  z.object({ kind: z.literal("search-learned-facts"), query }),
  z.object({ kind: z.literal("forget-learned-fact"), id: factId, query, confirm }),
  z.object({
    kind: z.literal("learning"),
    channels: z.array(z.string().max(32)).max(MAX_LEARNING_CHANNELS),
  }),
  z.object({ kind: z.literal("default-limit"), amount }),
  z.object({ kind: z.literal("member-limit"), member: memberId, amount }),
]);

const schedule = z
  .discriminatedUnion("action", [
    z.object({ action: z.enum(["run", "pause", "resume"]) }),
    z.object({ action: z.literal("delete"), confirm }),
  ])
  .and(z.object({ scheduleId: z.string().regex(/^[a-z2-7]{6}$/) }));

function workspaceNotice(team?: string) {
  return team ? fullMemberRequired : "Add Carl to Slack to manage a workspace here.";
}

export async function loadWorkspaceData<T extends { readonly role: MemberRole }>(
  request: Request,
  services: Services,
  load: (binding: ConnectionsBinding, caller: Caller) => Promise<T>,
) {
  const scope = await dashboardCaller(request, services);
  if (scope instanceof Response) return scope;
  const { team, caller } = scope;
  const binding = services.connections;
  if (!caller) return { team, notice: workspaceNotice(team) };
  const result = binding && (await agentData(() => load(binding, caller)));
  if (!result) return { team, notice: dashboardUnavailable };
  if (result.role === "ineligible") return { team, notice: fullMemberRequired };
  return { team, result };
}

export async function settingsPage(
  request: Request,
  services: Services,
  kind?: "channels" | "members",
) {
  const data = await loadWorkspaceData(request, services, async (binding, caller) => {
    const [settings, names, learned] = await Promise.all([
      binding.settings(caller),
      // Without names the page still works, so Slack being slow or busy doesn't hide it.
      kind && agentData(() => binding.directory({ ...caller, kind })),
      kind === "channels"
        ? agentData(() => binding.learnedFacts({ ...caller, query: "" }))
        : undefined,
    ]);
    return { role: settings.role, settings, names, learned };
  });
  if (data instanceof Response) return data;
  const { result, ...scope } = data;
  const settings = result?.settings;
  return {
    ...scope,
    settings: settings?.role === "ineligible" ? undefined : settings,
    names: result?.names,
    learned: result?.learned,
  };
}

export async function schedulesPage(request: Request, services: Services) {
  const data = await loadWorkspaceData(request, services, (binding, caller) =>
    binding.schedules(caller),
  );
  if (data instanceof Response) return data;
  const { result, ...scope } = data;
  const schedules = result?.role === "ineligible" ? undefined : result?.schedules;
  const added = new URL(request.url).searchParams.get("added");
  return { ...scope, schedules, added: schedules?.find(({ id }) => id === added) };
}

interface ActionResult {
  readonly notice?: string | undefined;
  readonly search?: { readonly query: string; readonly learned: LearnedFacts } | undefined;
}

/** A search is answered by the form post itself, so its words stay out of the page URL. */
async function searchFacts(binding: ConnectionsBinding, caller: Caller, query: string) {
  const learned = await binding.learnedFacts({ ...caller, query });
  return learned && { search: { query, learned } };
}

/** Keeps the member's search on the page, now without the fact. */
async function forgetFact(
  binding: ConnectionsBinding,
  caller: Caller,
  { id, query }: { readonly id: number; readonly query: string },
) {
  const { notice } = await binding.forgetLearnedFact({ ...caller, id });
  const found = query ? await agentData(() => searchFacts(binding, caller, query)) : undefined;
  return { notice, ...found };
}

async function dashboardAction(
  request: Request,
  services: Services,
  page: "settings" | "schedules",
) {
  if (!dashboardPost(request, services))
    return new Response("Invalid request origin", { status: 403 });
  const fields = await agentData(async () => {
    const form = await request.formData();
    const all: Record<string, unknown> = Object.fromEntries(form);
    // The fields with many values.
    all.channels = form.getAll("channels");
    all.members = form.getAll("members");
    return all;
  });
  const team = workspaceId.safeParse(fields?.team);
  if (!team.success) return { notice: "Choose a Slack workspace." };
  const binding = services.connections;
  if (!binding) return { notice: dashboardUnavailable };
  const scope = await dashboardCaller(request, services, team.data);
  if (scope instanceof Response) return scope;
  if (!scope.caller) return { notice: fullMemberRequired };
  const caller = scope.caller;
  const result = await agentData(async (): Promise<ActionResult | undefined> => {
    if (page === "schedules") {
      const parsed = schedule.safeParse(fields);
      if (!parsed.success)
        return Promise.resolve({ notice: "Check the scheduled task action and try again." });
      const { scheduleId, action } = parsed.data;
      return binding.changeSchedule({ ...caller, action: { scheduleId, action } });
    }
    const parsed = await setting.safeParseAsync(fields);
    if (!parsed.success) return { notice: "Check the value and try again." };
    if (parsed.data.kind === "search-learned-facts")
      return searchFacts(binding, caller, parsed.data.query);
    if (parsed.data.kind === "forget-learned-fact") return forgetFact(binding, caller, parsed.data);
    // Pass only validated fields, keeping secrets out of loader and action data.
    return binding
      .changeSettings({ ...caller, action: parsed.data })
      .then(({ notice }) => ({ notice }));
  });
  return result ?? { notice: dashboardUnavailable };
}

export const settingsAction = (request: Request, services: Services) =>
  dashboardAction(request, services, "settings");

export const schedulesAction = (request: Request, services: Services) =>
  dashboardAction(request, services, "schedules");
