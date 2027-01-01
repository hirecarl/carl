import { chatCommand, estimateScheduledInput, isScheduleRequest, replyPrivately } from "@carl/core";
import type { CarlCommands, InboundMessage } from "@carl/core";
import type { z } from "zod";
import { commandHelp, connectionCommand } from "./mcp/commands.js";
import { mcpSetupRequired } from "./mcp/workspace.js";
import { changeMemory, listMemory } from "./memory-commands.js";
import {
  changeFollow,
  changeSchedule,
  changeScheduleEndDate,
  changeWebhook,
  draftSchedule,
  listSchedules,
  scheduleHelp,
  scheduleRuns,
} from "./schedule-commands.js";
import { draftScheduleEdit } from "./schedule-edit-commands.js";
import { draftJob, manageJob } from "./job-commands.js";
import { isApiTask } from "./public-api/contracts.js";
import type { ScheduleCommands } from "./schedule-preview.js";
import { changeSkillText } from "./skill-commands.js";
import { errorCode } from "./wiring/config.js";
import type { wireThread } from "./wiring/thread.js";

type ThreadWiring = Awaited<ReturnType<typeof wireThread>>;
interface CommandReply {
  readonly text: string;
  readonly acknowledgment?: string | undefined;
}

const failed = "Carl couldn't run that command. Try again in a moment.";

/** The schedule commands' dependencies for one workspace and member. */
export function scheduleCommands(wiring: ThreadWiring, message: InboundMessage): ScheduleCommands {
  const { workspace, chat, deps, mcp, orgId, model, maxOutputTokens, agentUrl, githubSchedules } =
    wiring;
  const { workspaceId, channelId, threadTs, userId } = message;
  return {
    store: workspace,
    profiles: chat,
    logger: deps.logger,
    orgId,
    clock: deps.clock,
    ...(githubSchedules && {
      githubAccess: (repo: string) => {
        const [owner = "", name = ""] = repo.split("/");
        return githubSchedules.host.resolveRepoAccess({
          owner,
          repo: name,
          orgId: githubSchedules.orgId,
        });
      },
    }),
    ...(mcp && {
      route: (text: string) => mcp.scheduleRoute({ actor: { memberId: userId, orgId }, text }),
    }),
    defaultModel: model,
    modelChoices: wiring.modelChoices,
    quote: (prompt, webhook, spec) =>
      deps.quote(spec, {
        inputTokensEstimate: estimateScheduledInput(prompt, userId, webhook),
        maxOutputTokens,
      }),
    agentUrl,
    // The command's reply says where the text went, so no acknowledgment is posted. An empty one
    // still lets Slack fall back to an ephemeral message when the DM can't be opened.
    sendPrivately: (text) =>
      chat.postPrivateMessage({ workspaceId, channelId, threadTs }, userId, text, ""),
  };
}

/**
 * Carl's commands as model tools for the member who sent `message`. The actor and conversation
 * come from the message, never from the model, and each command runs the same workspace methods
 * as its text parser, which enforce who may do what.
 */
export function carlCommands(message: InboundMessage, wiring: ThreadWiring): CarlCommands {
  const { chat, deps, mcp, orgId, workspace } = wiring;
  const { workspaceId, channelId, threadTs, userId: memberId, eventId } = message;
  const ref = { workspaceId, channelId, threadTs };
  const schedules = scheduleCommands(wiring, message);
  const memory = wiring.memory(message);
  let saves = 0;

  async function run(command: string, work: () => Promise<string>) {
    try {
      return await work();
    } catch (error) {
      deps.logger.warn("command.tool.failed", { command, code: errorCode(error) });
      return failed;
    }
  }

  async function deliver({ text, acknowledgment }: CommandReply) {
    if (!acknowledgment) return text;
    await replyPrivately(chat, ref, memberId, text, acknowledgment);
    return channelId.startsWith("D")
      ? "Carl posted the result privately in this conversation. Don't repeat or guess it."
      : `Carl sent the result by direct message and told the member: "${acknowledgment}" Don't repeat or guess it.`;
  }

  function connection(command: z.input<typeof connectionCommand>) {
    return run(command.kind, async () => {
      if (!mcp) return mcpSetupRequired;
      const action = connectionCommand.safeParse(command);
      if (!action.success) return commandHelp;
      return deliver(
        await mcp.command({
          action: action.data,
          actor: { memberId, ...(orgId === undefined ? {} : { orgId }) },
          channelId,
          threadTs,
        }),
      );
    });
  }

  return {
    connect: ({ target, ...input }) => {
      const api = /^api\s+(\S+)$/i.exec(target.trim())?.[1];
      return connection(
        api
          ? { kind: "connect-api", target: api, ...input }
          : { kind: "connect", target, ...input },
      );
    },
    listConnections: () => connection({ kind: "connections" }),
    manageConnection: ({ id, action }) => connection({ kind: action, id }),
    setToolAccess: ({ id, tool, access }) => connection({ kind: access, id, tool }),
    createSchedule: ({ request, model }) =>
      run("create_schedule", async () =>
        isScheduleRequest(chatCommand(request))
          ? ((await draftSchedule({ ...message, text: request }, schedules, model)) ?? scheduleHelp)
          : scheduleHelp,
      ),
    listSchedules: () => run("list_schedules", () => listSchedules(message, schedules)),
    manageSchedule: ({ id, action, endDate, member, value }) =>
      run("manage_schedule", () => {
        if (action === "follow" || action === "unfollow")
          return changeFollow(message, schedules, id, action);
        if (action === "handover") {
          if (!member) return Promise.resolve("Give the recipient's Slack member ID.");
          return workspace().then((store) =>
            store.offerScheduleHandover({
              workspaceId,
              orgId,
              memberId,
              scheduleId: id,
              target: member,
            }),
          );
        }
        if (action === "set_task" || action === "set_time" || action === "set_model")
          return draftScheduleEdit(message, schedules, id, action, value);
        if (action !== "set_end_date") return changeSchedule(message, schedules, id, action);
        if (endDate === undefined)
          return Promise.resolve("Give an end date, or use null to clear it.");
        return changeScheduleEndDate(message, schedules, id, endDate);
      }),
    listScheduleRuns: ({ id }) =>
      run("list_schedule_runs", () => scheduleRuns(message, schedules, id)),
    // The reply never contains the URL; it went to the member privately.
    scheduleWebhook: ({ id, action }) =>
      run(
        "schedule_webhook",
        async () =>
          `${await changeWebhook(message, schedules, id, action)} Don't repeat or guess the URL.`,
      ),
    remember: ({ fact }) =>
      run("remember", () =>
        changeMemory(memory, {
          kind: "save",
          eventId: `${eventId}:${String(++saves)}`,
          text: fact,
        }),
      ),
    listMemory: () => run("list_memory", () => listMemory(memory)),
    editMemory: ({ id, fact }) =>
      run("change_memory", () => changeMemory(memory, { kind: "edit", id, text: fact })),
    deleteMemory: ({ id }) =>
      run("change_memory", () => changeMemory(memory, { kind: "delete", id })),
    changeSkill: (input) =>
      run("change_skill", async () =>
        changeSkillText(await workspace(), { workspaceId, orgId, memberId }, input),
      ),
    // An API request has nobody in the thread to confirm a job or answer its questions.
    ...(!isApiTask(eventId) && {
      jobs: {
        inDm: channelId.startsWith("D"),
        create: (input) =>
          run("create_job", () =>
            draftJob(
              message,
              {
                ...schedules,
                ownKey: wiring.ownKey,
                post: async (text) => {
                  await chat.postMessage(ref, text);
                },
                ...(mcp && {
                  routeConnections: (connectionIds) =>
                    mcp.scheduleRoute({ actor: { memberId, orgId }, connectionIds }),
                }),
              },
              input,
            ),
          ),
        manage: (input) =>
          run(
            "manage_job",
            async () =>
              (await manageJob(message, schedules, input)) ??
              "I couldn't find that job. Use `jobs` to check the ID.",
          ),
      },
    }),
  };
}
