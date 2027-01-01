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

const rememberedWorkspaces = 64;
const recorded = new Map<WorkspaceId, Promise<void>>();

export const recordSetupEvent: MiddlewareHandler<{
  Bindings: Env;
  Variables: SetupEventVariables;
}> = async (context, next) => {
  await next();
  const workspace = context.var.setupEvent;
  if (!workspace || recorded.has(workspace)) return;

  const work = getAgentByName(context.env.WORKSPACE_AGENT, workspace)
    .then((agent) => agent.recordSetupSlackEvent())
    .catch((error: unknown) => {
      if (recorded.get(workspace) === work) recorded.delete(workspace);
      agentLogger().warn("setup.event.record_failed", { code: errorCode(error) });
    });
  recorded.set(workspace, work);
  if (recorded.size > rememberedWorkspaces) {
    const oldest = recorded.keys().next().value;
    if (oldest !== undefined) recorded.delete(oldest);
  }
  context.executionCtx.waitUntil(work);
};
