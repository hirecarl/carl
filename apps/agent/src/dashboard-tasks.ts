import {
  ModelPriceUnavailableError,
  connectionId,
  estimateScheduledInput,
  resolveScheduleModel,
  schedulePrompt,
  scheduleRule,
  scheduleZone,
} from "@carl/core";
import type { McpActor, MemberId, ModelSpec, OrgId, WorkspaceId } from "@carl/core";
import { quoteModelCost } from "@carl/metering";
import { SlackChannels, memberChannels } from "@carl/slack";
import type { SlackChatPlatform } from "@carl/slack";
import { z } from "zod";
import { canPinScheduleModel } from "./schedule-model.js";
import { agentLogger, errorCode } from "./wiring/config.js";
import type { agentConfig } from "./wiring/config.js";
import type { WorkspaceAgent } from "./workspace-agent.js";

const promptLimit = 2_000;

export const newTask = z.object({
  prompt: z.string().trim().pipe(schedulePrompt),
  days: z.array(z.int().min(0).max(6)).min(1).max(7),
  time: z.string(),
  /** Without one, Carl sends the results to the member directly. */
  channelId: z.string().max(32).optional(),
  /** Null uses no connection, whatever the prompt names. */
  connectionId: connectionId.nullable(),
  model: z.string().min(1).max(250).optional(),
});

interface TaskServices {
  readonly workspace: WorkspaceId;
  readonly actor: McpActor & { readonly memberId: MemberId; readonly orgId: OrgId };
  readonly stub: Pick<WorkspaceAgent, "mcpScheduleRoute" | "threadModel" | "createSchedule">;
  readonly slack: Pick<SlackChatPlatform, "memberProfile">;
  readonly installed: { readonly token: string };
  readonly config: ReturnType<typeof agentConfig>;
}

/** The member's Slack time zone, or UTC, as for a schedule drafted in Slack. */
async function memberZone({ slack, workspace, actor }: TaskServices) {
  const { tz } = await slack.memberProfile(workspace, actor.memberId);
  return scheduleZone.safeParse(tz).data ?? "UTC";
}

/** The most one run's model call can cost with any prompt the form accepts, if it has a price. */
function runCost({ actor, config }: TaskServices, spec: ModelSpec) {
  try {
    return quoteModelCost(spec, {
      inputTokensEstimate: estimateScheduledInput("x".repeat(promptLimit), actor.memberId),
      maxOutputTokens: config.MAX_OUTPUT_TOKENS,
    });
  } catch (error) {
    if (error instanceof ModelPriceUnavailableError) return undefined;
    throw error;
  }
}

export async function taskDefaults(services: TaskServices, isAdmin: boolean) {
  const { actor, config, installed, stub, workspace } = services;
  const [tz, selection, channels] = await Promise.all([
    memberZone(services),
    stub.threadModel(workspace),
    memberChannels(installed.token, actor.memberId).catch((error: unknown) => {
      // The task can still go to the member directly.
      agentLogger().warn("dashboard.member_channels.failed", {
        workspaceId: workspace,
        code: errorCode(error),
      });
    }),
  ]);
  const defaultModel = selection.model ?? { provider: config.MODEL_PROVIDER, id: config.MODEL_ID };
  return {
    tz,
    cost: runCost(services, defaultModel),
    models: selection.choices
      .filter((spec) => canPinScheduleModel(spec, defaultModel, isAdmin))
      .map((spec) => ({ spec, cost: runCost(services, spec) })),
    memberChannels: channels?.names.map(({ id }) => id),
  };
}

/** Saves a task from the web under the rules a schedule drafted in Slack follows. */
export async function createTask(services: TaskServices, task: z.output<typeof newTask>) {
  const { stub, actor, workspace, installed } = services;
  const { prompt, days, time, channelId, connectionId: picked } = task;
  const rule = scheduleRule.safeParse({ kind: "weekly", days: days.toSorted(), time });
  if (!rule.success) return { notice: "Choose a day and time." };
  let model: ModelSpec | null = null;
  if (task.model !== undefined) {
    const { choices } = await stub.threadModel(workspace);
    const selection = resolveScheduleModel(task.model, choices);
    if ("error" in selection) return { notice: selection.error };
    model = selection.model;
  }
  const connection =
    picked === null
      ? undefined
      : await stub.mcpScheduleRoute({ actor, text: prompt, connectionId: picked });
  if (connection?.kind === "refused") return { notice: connection.message };
  if (connection?.kind === "none") return { notice: "Choose a connection that still works." };
  const slack = new SlackChannels(installed.token);
  if (channelId !== undefined) {
    if (connection?.private)
      return {
        notice: `${connection.name} is connected only for you, so this task can only message you directly.`,
      };
    const [channel, theirs] = await Promise.all([
      slack.info(channelId),
      memberChannels(installed.token, actor.memberId),
    ]);
    // In Slack a member asks from inside the channel, so here they must be in it too.
    if (
      !channel?.is_member ||
      channel.is_ext_shared ||
      !theirs.names.some(({ id }) => id === channelId)
    )
      return { notice: "Choose a public channel that you and Carl are both in." };
  }
  const result = await stub.createSchedule({
    workspaceId: workspace,
    orgId: actor.orgId,
    memberId: actor.memberId,
    channelId: channelId ?? (await slack.openDm(actor.memberId)),
    prompt,
    rule: rule.data,
    tz: await memberZone(services),
    connectionId: connection?.id ?? null,
    model,
  });
  if (result.kind === "model_refused") return { notice: result.error };
  return result.kind === "saved"
    ? { created: result.schedule.id }
    : { notice: "Choose a day and time." };
}
