import {
  InsufficientFundsError,
  JobLimitError,
  NotInstalledError,
  PlanInactiveError,
  SandboxLimitError,
  SpendLimitError,
  ToolLimitError,
  formatUsd,
  ValidationError,
  noopTelemetry,
} from "@carl/core";
import type {
  AnalysisSandbox,
  AnalysisServices,
  BillingGate,
  InboundMessage,
  McpSearchRequest,
  McpToolRequest,
  ModelKeyProvider,
  ModelSpec,
  OrgId,
  TaskDependencies,
  WorkspaceId,
} from "@carl/core";
import { quoteModelCost, quoteSandboxCost } from "@carl/metering";
import { SlackChatPlatform } from "@carl/slack";
import { getAgentByName } from "agents";
import type { z } from "zod";
import { analysisSandbox } from "../analysis-sandbox.js";
import type { knowledgeCommandInput } from "../knowledge-runtime.js";
import type { commandRequest } from "../mcp/commands.js";
import type { ScheduleRouteRequest, Selection } from "../mcp/workspace.js";
import { relevantFacts } from "../memory-commands.js";
import type { MemoryChange } from "../workspace-memory.js";
import { workspaceAdmins } from "./admins.js";
import { wireCoding, wireGitHubAccess } from "./coding.js";
import type { CodingOverrides } from "./coding.js";
import { agentConfig, agentLogger } from "./config.js";
import { modeServices } from "./mode.js";

function workspaceBilling(
  workspace: () => Promise<ReturnType<Env["WORKSPACE_AGENT"]["get"]>>,
  orgId: OrgId | undefined,
  /** Whether this task runs on the workspace's own key, fixed when the task was wired. */
  ownKey: boolean,
): BillingGate {
  return {
    async reserve(request) {
      const result = await (await workspace()).reserve(request, orgId, undefined, ownKey);
      // Durable Object RPC preserves the values of this union, not custom error classes.
      if (result.kind === "spend_limit") throw new SpendLimitError(result.scope);
      if (result.kind === "insufficient_funds") throw new InsufficientFundsError();
      if (result.kind === "plan_inactive") throw new PlanInactiveError();
      if (result.kind === "sandbox_limit") throw new SandboxLimitError(result.limit);
      if (result.kind === "tool_limit") throw new ToolLimitError(result.limit);
      if (result.kind === "job_limit") throw new JobLimitError(formatUsd(result.cap));
      if (result.kind === "not_installed") throw new NotInstalledError();
      return result.reservation;
    },
    async settle(id, actual, tokens) {
      await (await workspace()).settle(id, actual, undefined, tokens);
    },
    async release(id) {
      await (await workspace()).release(id);
    },
  };
}

/** For the model when the deployment has no sandbox (ADR 0030). */
const analysisUnavailable =
  "Running code, charts and spreadsheet files are off here. If asked, say an admin can run `pnpm deploy:sandbox` (Workers Paid) to turn them on.";

interface ThreadOverrides extends CodingOverrides {
  readonly analysis?: (threadName: string) => AnalysisSandbox;
  readonly models?: ModelKeyProvider;
  readonly modelFetch?: typeof fetch;
}

export async function wireThread(
  env: Env,
  workspaceId: WorkspaceId,
  overrides?: ThreadOverrides,
  audience?: Pick<InboundMessage, "userId" | "internalChannel">,
) {
  const config = agentConfig(env);
  const services = modeServices(env, config);
  const { token, orgId } = await services.credentials(workspaceId);
  const logger = agentLogger(config.LOG_LEVEL);
  const connect = () => getAgentByName(env.WORKSPACE_AGENT, workspaceId);
  let stub: ReturnType<typeof connect> | undefined;
  const workspace = () => (stub ??= connect());
  // The admin's App Home choice, else MODEL_PROVIDER/MODEL_ID, plus the keys saved there: they
  // run self-host Carl, and a hosted workspace that switched to its own key.
  const chosen = await (await workspace()).threadModel(workspaceId);
  const model: ModelSpec = chosen.model
    ? { provider: chosen.model.provider, id: chosen.model.id }
    : { provider: config.MODEL_PROVIDER, id: config.MODEL_ID };
  const memoryScope = (channelId: string) => ({ workspaceId, channelId, orgId });
  const listMemory = async (channelId: string) =>
    (await workspace()).listChannelMemory(memoryScope(channelId));
  const memory = (message: InboundMessage) => ({
    list: () => listMemory(message.channelId),
    async change(action: MemoryChange) {
      return (await workspace()).changeChannelMemory(memoryScope(message.channelId), action, {
        memberId: message.userId,
        messageTs: message.messageTs,
      });
    },
  });
  const knowledge =
    (message: InboundMessage) => async (command: z.input<typeof knowledgeCommandInput>) =>
      (await workspace()).knowledgeCommand(memoryScope(message.channelId), message.userId, command);
  const chat = new SlackChatPlatform(
    {
      botToken: (team) => {
        if (team !== workspaceId)
          throw new ValidationError("Slack workspace does not match the thread");
        return Promise.resolve(token);
      },
    },
    logger,
  );
  const media = services.media(model.provider, chosen.keys, chosen.ownKey, overrides?.modelFetch);
  const deps: TaskDependencies = {
    chat,
    models: overrides?.models ?? services.models(overrides?.modelFetch, chosen.keys, chosen.ownKey),
    billing: workspaceBilling(workspace, orgId, chosen.ownKey),
    deferStoppedCharge: async (charge) => (await workspace()).deferStoppedCharge(charge),
    quote: quoteModelCost,
    telemetry: noopTelemetry,
    logger,
    clock: Date.now,
    recall: async (ref, request) => {
      const saved = relevantFacts(await listMemory(ref.channelId), request);
      const learned = config.CARL_CHANNEL_LEARNING
        ? await (
            await workspace()
          ).recallKnowledge(
            memoryScope(ref.channelId),
            request,
            audience?.userId,
            audience?.internalChannel,
          )
        : [];
      return [...saved, ...learned];
    },
    skills: {
      list: async (memberId) => (await workspace()).skillCatalog({ workspaceId, orgId, memberId }),
      load: async ({ member: memberId, scope, name, file }) =>
        (await workspace()).loadSkill({ workspaceId, orgId, memberId }, { scope, name }, file),
    },
    ...(services.topUpUrl === undefined ? {} : { topUpUrl: services.topUpUrl }),
    ...(chosen.instructions ? { workspaceInstructions: chosen.instructions } : {}),
    ...(env.CODE_SANDBOX ? {} : { analysisUnavailable }),
    brand: async () => (await workspace()).brandKit(workspaceId),
  };
  const sandbox = env.CODE_SANDBOX;
  // One container per thread, shared with coding tasks, which run one at a time with it.
  const analysis =
    sandbox &&
    ((threadName: string): AnalysisServices => ({
      sandbox: overrides?.analysis?.(threadName) ?? analysisSandbox(sandbox.getByName(threadName)),
      quote: quoteSandboxCost,
    }));
  const github = wireGitHubAccess(env, config, orgId, logger, overrides);
  const coding = wireCoding(sandbox, github, overrides);
  const verifyWorkspace = async () => {
    if ((await services.credentials(workspaceId)).orgId !== orgId) throw new NotInstalledError();
  };
  const mcp = config.mcp && {
    command: async (request: z.input<typeof commandRequest>) =>
      (await workspace()).mcpCommand(request),
    tools: async (request: Selection) => (await workspace()).mcpTools(request),
    scheduleRoute: async (request: ScheduleRouteRequest) =>
      (await workspace()).mcpScheduleRoute(request),
    call: async (request: McpToolRequest) => (await workspace()).callMcpTool(request),
    search: async (request: McpSearchRequest) => (await workspace()).searchMcpTools(request),
    refresh: async () => {
      await (await workspace()).refreshMcpTools();
    },
  };
  const admins = workspaceAdmins({
    workspaceId,
    chat,
    installer: () => services.installer(workspaceId),
    logger,
  });
  return {
    chat,
    admins,
    orgId,
    workspace,
    deps,
    memory,
    knowledge,
    mcp,
    model,
    modelChoices: chosen.choices,
    /** Model and server time cost nothing here, so a job's cap can't hold them back. */
    ownKey: chosen.ownKey,
    analysis,
    coding: coding && { ...coding, verifyWorkspace },
    media,
    githubSchedules: config.GITHUB_WEBHOOK_SECRET ? github : undefined,
    maxOutputTokens: config.MAX_OUTPUT_TOKENS,
    agentUrl: config.agentUrl,
    pagesUrl: config.pagesUrl,
  };
}
