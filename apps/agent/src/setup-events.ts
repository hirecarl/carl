import { workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { getAgentByName } from "agents";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { agentLogger, errorCode } from "./wiring/config.js";

export interface SetupEventVariables {
  setupEvent?: WorkspaceId;
}

const eventCallback = z.object({ type: z.literal("event_callback"), team_id: workspaceId });

export function setupEventWorkspace(payload: unknown) {
  return eventCallback.safeParse(payload).data?.team_id;
}

export const setupEventIntervalMs = 60 * 60_000;

const rememberedWorkspaces = 64;
const recorded = new Map<WorkspaceId, { receivedAt: number }>();

export const recordSetupEvent: MiddlewareHandler<{
  Bindings: Env;
  Variables: SetupEventVariables;
}> = async (context, next) => {
  const receivedAt = Date.now();
  await next();
  const workspace = context.var.setupEvent;
  if (!workspace) return;
  const previous = recorded.get(workspace);
  if (previous && previous.receivedAt > receivedAt - setupEventIntervalMs) return;

  const record = { receivedAt };
  recorded.delete(workspace);
  recorded.set(workspace, record);
  if (recorded.size > rememberedWorkspaces) {
    const oldest = recorded.keys().next().value;
    if (oldest !== undefined) recorded.delete(oldest);
  }
  context.executionCtx.waitUntil(
    Promise.resolve()
      .then(() => getAgentByName(context.env.WORKSPACE_AGENT, workspace))
      .then((agent) => agent.recordSetupSlackEvent(receivedAt))
      .catch((error: unknown) => {
        if (recorded.get(workspace) === record) recorded.delete(workspace);
        agentLogger().warn("setup.event.record_failed", { code: errorCode(error) });
      }),
  );
};
