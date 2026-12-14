import {
  ModelPriceUnavailableError,
  connectionId,
  estimateScheduledInput,
  schedulePrompt,
  scheduleRule,
  scheduleZone,
} from "@carl/core";
import type { McpActor, MemberId, OrgId, WorkspaceId } from "@carl/core";
import { quoteModelCost } from "@carl/metering";
import { SlackChannels } from "@carl/slack";
import type { SlackChatPlatform } from "@carl/slack";
import { z } from "zod";
import type { agentConfig } from "./wiring/config.js";
import type { WorkspaceAgent } from "./workspace-agent.js";

const promptLimit = 2_000;

export const newTask = z.object({
  prompt: z.string().trim().pipe(schedulePrompt),
  days: z.array(z.int().min(0).max(6)).min(1).max(7),
  time: z.string(),
  /** Without one, Carl sends the results to the member directly. */
  channelId: z.string().max(32).optional(),
  connectionId: connectionId.optional(),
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
async function runCost({ stub, workspace, actor, config }: TaskServices) {
  const { model } = await stub.threadModel(workspace);
  const spec = model ?? { provider: config.MODEL_PROVIDER, id: config.MODEL_ID };
  try {
    return quoteModelCost(
      { provider: spec.provider, id: spec.id },
      {
        inputTokensEstimate: estimateScheduledInput("x".repeat(promptLimit), actor.memberId),
        maxOutputTokens: config.MAX_OUTPUT_TOKENS,
      },
    );
  } catch (error) {
    if (error instanceof ModelPriceUnavailableError) return undefined;
    throw error;
  }
}

export async function taskDefaults(services: TaskServices) {
  const [tz, cost] = await Promise.all([memberZone(services), runCost(services)]);
  return { tz, cost };
}

/** Saves a task from the web under the rules a schedule drafted in Slack follows. */
export async function createTask(services: TaskServices, task: z.output<typeof newTask>) {
  const { stub, actor, workspace, installed } = services;
  const { prompt, days, time, channelId, connectionId: picked } = task;
  const rule = scheduleRule.safeParse({ kind: "weekly", days: days.toSorted(), time });
  if (!rule.success) return { notice: "Choose a day and time." };
  const route = await stub.mcpScheduleRoute({ actor, text: prompt, connectionId: picked });
  if (route.kind === "refused") return { notice: route.message };
  const connection = route.kind === "connection" ? route : undefined;
  const slack = new SlackChannels(installed.token);
  if (channelId !== undefined) {
    if (connection?.private)
      return {
        notice: `${connection.name} is connected only for you, so this task can only message you directly.`,
      };
    const channel = await slack.info(channelId);
    if (!channel?.is_member || channel.is_ext_shared)
      return { notice: "Choose a public channel Carl is in." };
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
  });
  return result.kind === "saved"
    ? { created: result.schedule.id }
    : { notice: "Choose a day and time." };
}
