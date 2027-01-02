import { mcpPresets, scheduleConnectionIds, workspaceId } from "@carl/core";
import type { McpPreset } from "@carl/core";
import { redirect } from "react-router";
import { z } from "zod";
import type { Connection } from "./connections-binding.js";
import { plainText } from "./connections.js";
import {
  agentData,
  dashboardCaller,
  dashboardPost,
  dashboardUnavailable,
  fullMemberRequired,
} from "./dashboard-session.js";
import type { Services } from "./dashboard-session.js";
import { loadWorkspaceData } from "./dashboard-settings.js";
import { ownTask, readyMadeTasks, repeats } from "./ready-made-tasks.js";
import type { ReadyMadeTask } from "./ready-made-tasks.js";

type Connected = Connection & { readonly preset: McpPreset | null };

/** The connections a task could use: any working one for a task of the member's own. */
function usable(task: ReadyMadeTask, connections: readonly Connected[]) {
  return connections
    .filter(
      ({ status, preset }) =>
        status === "active" && (task === ownTask || (preset && task.tools.includes(preset))),
    )
    .map(({ id, name, preset, private: personal }) => ({ id, name, preset, personal }));
}

/** The connections the form starts with ticked. */
function preselected({ tools, together }: ReadyMadeTask, connections: ReturnType<typeof usable>) {
  if (!tools.length) return [];
  const picked = together
    ? tools.flatMap((tool) => connections.find(({ preset }) => preset === tool) ?? [])
    : connections.slice(0, 1);
  return picked.map(({ id }) => id);
}

/** The services a task works with, without any this Carl can't sign in to yet. */
function services({ tools }: ReadyMadeTask, notSetUp: readonly McpPreset[]) {
  return tools
    .filter((preset) => !notSetUp.includes(preset))
    .map((preset) => ({ preset, name: mcpPresets[preset].name }));
}

export async function readyMadePage(request: Request, web: Services) {
  const data = await loadWorkspaceData(request, web, (binding, caller) => binding.list(caller));
  if (data instanceof Response) return data;
  const { result, ...scope } = data;
  const tasks = result && [
    ...readyMadeTasks.flatMap((task) => {
      const tools = services(task, result.notSetUp);
      const ready = !task.tools.length || usable(task, result.connections).length > 0;
      const { id, title, about } = task;
      return ready || tools.length ? [{ id, title, about, tools, ready }] : [];
    }),
  ];
  return { ...scope, tasks: tasks?.toSorted((a, b) => Number(b.ready) - Number(a.ready)) };
}

export async function newTaskPage(request: Request, web: Services, id: string) {
  const task = [...readyMadeTasks, ownTask].find((known) => known.id === id);
  const data = await loadWorkspaceData(request, web, async (binding, caller) => {
    const [listed, defaults, channels] = await Promise.all([
      binding.list(caller),
      binding.taskDefaults(caller),
      // Without channel names the task can still go to the member directly.
      agentData(() => binding.directory({ ...caller, kind: "channels" })),
    ]);
    return { role: listed.role, listed, defaults, channels };
  });
  if (data instanceof Response) return data;
  const { result, ...scope } = data;
  if (!task) return { ...scope, notice: "That task isn’t available. Choose another one." };
  if (!result || result.defaults.role === "ineligible") return scope;
  const { listed, defaults, channels } = result;
  const theirs = defaults.memberChannels && new Set(defaults.memberChannels);
  return {
    ...scope,
    task,
    tools: services(task, listed.notSetUp),
    connections: usable(task, listed.connections),
    preselected: preselected(task, usable(task, listed.connections)),
    tz: defaults.tz,
    cost: defaults.cost,
    models: defaults.models,
    channels: channels &&
      theirs && {
        ...channels,
        names: channels.names.filter(({ id, joined }) => joined && theirs.has(id)),
      },
  };
}

const days = z
  .enum(repeats.map(({ value }) => value))
  .transform((value) => repeats.find((repeat) => repeat.value === value)?.days ?? []);
const form = z
  .object({
    team: workspaceId,
    prompt: z.string().trim().min(1).max(2_000),
    repeat: days,
    time: z.string().regex(/^\d{2}:\d{2}$/),
    model: z.string().max(250).optional(),
  })
  .and(
    z.discriminatedUnion("to", [
      z.object({ to: z.literal("me") }),
      z.object({ to: z.literal("channel"), channel: z.string().min(1).max(32) }),
    ]),
  );

export async function newTaskAction(request: Request, web: Services) {
  if (!dashboardPost(request, web)) return new Response("Invalid request origin", { status: 403 });
  const input = await agentData(() => request.formData());
  const fields = form.safeParse(input && Object.fromEntries(input));
  if (!fields.success)
    return { notice: "Fill in what Carl should do, when, and where to post it." };
  const ids = scheduleConnectionIds.safeParse(
    input?.getAll("connection").filter((id) => id !== "") ?? [],
  );
  if (!ids.success) return { notice: ids.error.issues[0]?.message ?? "Choose valid connections." };
  const { team, prompt, repeat, time, model } = fields.data;
  const scope = await dashboardCaller(request, web, team);
  if (scope instanceof Response) return scope;
  const { caller } = scope;
  const binding = web.connections;
  if (!binding) return { notice: dashboardUnavailable };
  if (!caller) return { notice: fullMemberRequired };
  const channelId = fields.data.to === "channel" ? fields.data.channel : undefined;
  const task = {
    prompt,
    days: repeat,
    time,
    channelId,
    connectionIds: ids.data,
    ...(model && { model }),
  };
  const result = await agentData(() => binding.createSchedule({ ...caller, task }));
  if (!result) return { notice: dashboardUnavailable };
  if ("notice" in result) return { notice: plainText(result.notice) };
  const added = new URLSearchParams({ team, added: result.created });
  return redirect(`/app/schedules?${added.toString()}`, 303);
}
