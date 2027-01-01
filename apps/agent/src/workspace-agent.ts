import { auditSpend, taskCharges } from "@carl/billing";
import {
  ConfigError,
  InsufficientFundsError,
  NotInstalledError,
  PlanInactiveError,
  ReservationError,
  SandboxLimitError,
  SpendLimitError,
  ToolLimitError,
  ValidationError,
  auditRetentionMs,
  auditExportPageSize,
  browserLimits,
  auditRowLimit,
  describeSchedule,
  githubScheduleRepo,
  mcpPreset,
  mcpPresets,
  mcpOwnApp,
  memberId,
  microUsd,
  modelSpec,
  oauthClientsFor,
  presetNotSetUp,
  orgId,
  reservationId,
  taskId,
  workspaceId,
  connectionId,
  mcpActor,
  mcpToolRequest,
  graceNudge,
} from "@carl/core";
import type {
  AuditCursor,
  AuditRow,
  AuditSetting,
  DeferredStoppedCharge,
  Logger,
  McpActor,
  McpOAuthClients,
  McpSearchRequest,
  McpSearchResult,
  McpToolRequest,
  MemberId,
  MicroUsd,
  ModelProvider,
  OrgId,
  PageChange,
  PageDraft,
  Reservation,
  ReservationId,
  SpendRequest,
  TokenCount,
  WorkspaceId,
} from "@carl/core";
import { monthlyPeriod, quoteModelCost } from "@carl/metering";
import type { SlackScheduleMessage } from "@carl/slack";
import {
  MAX_HOME_RECEIPTS,
  SlackChannels,
  SlackChatPlatform,
  escapeSlack,
  channelObservation,
  slackScheduleMessage,
  slackErrorCode,
} from "@carl/slack";
import type { ChannelObservation } from "@carl/slack";
import { Agent, getAgentByName } from "agents";
import { z } from "zod";
import { threadAgentName } from "./job.js";
import { recordGitHubDelivery, readGitHubDelivery } from "./github-delivery-status.js";
import { apiAccessChange, apiCaller, apiJob, isApiTask } from "./public-api/contracts.js";
import type { ApiJob, ApiResult, apiRequest } from "./public-api/contracts.js";
import { WorkspaceApi } from "./public-api/workspace-api.js";
import { WorkspacePages, pageCaller, pageOperation, ticketMs } from "./pages/store.js";
import type { PageActor, PageCaller, PageOperation } from "./pages/store.js";
import { KnowledgeModel } from "./knowledge-model.js";
import {
  KnowledgeRuntime,
  knowledgeCommandInput,
  learnedFactId,
  learnedFactSearch,
  learningChannelsChange,
} from "./knowledge-runtime.js";
import { callbackRejected, connectLinkExpired } from "./mcp/browser.js";
import { WorkspaceMcpClient } from "./mcp/client.js";
import type { commandRequest } from "./mcp/commands.js";
import { McpCrypto } from "./mcp/crypto.js";
import {
  EncryptedMcpOAuthProvider,
  mcpCallbackUrl,
  mcpClientUrl,
  mcpSharedCallbackUrl,
  ownAppPurpose,
  preRegisteredSignIn,
} from "./mcp/oauth.js";
import { RestClient } from "./mcp/rest.js";
import { McpStore } from "./mcp/store.js";
import { WorkspaceMcp, mcpSetupRequired } from "./mcp/workspace.js";
import type {
  RouteResult,
  ScheduleRouteRequest,
  Selection,
  WebCommandRequest,
  WebCommandResult,
  WebConnections,
} from "./mcp/workspace.js";
import {
  draftOwner,
  draftSchedule,
  scheduleEditDraft,
  newSchedule,
  handoverDecision,
  handoverRequest,
  scheduleAnchor,
  scheduleApprovalCompletion,
  scheduleApprovalFailure,
  scheduleChange,
  scheduleEndDateChange,
  scheduleFinish,
  scheduleFollowChange,
  scheduleFollower,
  scheduleFollowerDelivery,
  scheduleGitHubCall,
  scheduleList,
  scheduleLookup,
  scheduleNotes,
  scheduleOccurrence,
  scheduleRunKey,
  scheduleRunsRequest,
  scheduleTestReport,
  scheduleWebhookCall,
  webhookChange,
} from "./schedule-records.js";
import { sendScheduleNotice } from "./schedule-report.js";
import type {
  DraftOwner,
  NewSchedule,
  ScheduleAnchor,
  ScheduleApprovalFailure,
  ScheduleChange,
  ScheduleEndDateChange,
  ScheduleGitHubCall,
  ScheduleList,
  ScheduleLookup,
  ScheduleNotes,
  ScheduleOccurrence,
  ScheduleRunKey,
  ScheduleRunsRequest,
  ScheduleTestReport,
  ScheduleWebhookCall,
  WebhookChange,
} from "./schedule-records.js";
import { setupEventIntervalMs } from "./setup-events.js";
import { SpendNotices } from "./spend-notices.js";
import { shortSchedulePrompt } from "./slack-text.js";
import { reportWindow, usageSummary, weeklyUsage } from "./spend-summary.js";
import { workspaceAdmins } from "./wiring/admins.js";
import { agentConfig, agentLogger, errorCode } from "./wiring/config.js";
import { selfHostGeneration } from "./wiring/knowledge-install.js";
import { modeServices } from "./wiring/mode.js";
import { carlPaused } from "./pause.js";
import { bedrockCredentials } from "./wiring/model.js";
import { generationId, lookupGeneration } from "./wiring/openrouter-stopped.js";
import { reservationKeyPrefix } from "./wiring/workspace.js";
import type { BillingAccount, WorkspaceBilling } from "./wiring/workspace.js";
import { WorkspaceActivity, activityChange, activityScope } from "./workspace-activity.js";
import type { ActivityChange } from "./workspace-activity.js";
import {
  WorkspaceAudit,
  approvalAudit,
  auditExportRequest,
  auditRequest,
} from "./workspace-audit.js";
import type { ApprovalAudit, RecordSetting } from "./workspace-audit.js";
import { WorkspaceAutoTopUp, autoTopUpChange } from "./workspace-auto-top-up.js";
import { WorkspaceContext } from "./workspace-context.js";
import {
  WorkspaceHome,
  aiModeChange,
  instructionsChange,
  homeRequest,
  memoryDeletion,
  modelChange,
  modelKeyChange,
  modelKeyRemoval,
} from "./workspace-home.js";
import { WorkspaceLedger } from "./workspace-ledger.js";
import {
  WorkspaceLimits,
  defaultLimitChange,
  memberLimitChange,
  usageRequest,
} from "./workspace-limits.js";
import { WorkspaceMemory, memoryScope } from "./workspace-memory.js";
import type { MemoryChange, MemoryScope, MemorySource } from "./workspace-memory.js";
import { handoverDetails } from "./schedule-handover-card.js";
import { updateWelcome } from "./self-host-welcome-state.js";
import type { WelcomeOperation } from "./self-host-welcome-state.js";
import { WorkspaceBrand, brandChange, brandHome } from "./workspace-brand.js";
import type { BrandSave } from "./workspace-brand.js";
import { homeSchedules } from "./home-schedules.js";
import { WorkspaceSchedules } from "./workspace-schedules.js";
import type { TimerKind } from "./workspace-schedules.js";
import { jobAnswer, jobChange, jobSave, jobWait, jobWaitEnd } from "./job-records.js";
import { WorkspaceSettings, chosenMembersInput } from "./workspace-settings.js";
import { WorkspaceWipe } from "./workspace-wipe.js";
import { permalinkThread } from "./schedule-report.js";
import {
  WorkspaceSkills,
  savedSkill,
  skillActor,
  skillChange,
  skillTarget,
} from "./workspace-skills.js";
import type { SkillActor, SkillChange } from "./workspace-skills.js";

const claimTtlMs = 24 * 60 * 60 * 1_000;
const wipeTickSeconds = 60;
// Cloudflare can retain a queue delivery for up to 14 days.
const dropNoticeTtlMs = 14 * claimTtlMs;
const dropNoticePrefix = "drop-notice:";
const spendRequest = z.object({
  workspaceId,
  memberId,
  taskId,
  kind: z.enum(["model", "sandbox", "tool"]),
  maxCost: z.int().nonnegative().transform(microUsd),
  modelSpec: modelSpec.optional(),
});
const eventIdentifier = z.string().min(1);
const claimDeliveryId = eventIdentifier.optional();
const deliveryAttempts = z.int().positive().optional();
const expectedOrgId = orgId.optional();
const stoppedRetrySeconds = 60;
const stoppedDeadlineMs = 24 * 60 * 60 * 1_000;
const deferredStoppedCharge = z.object({
  reservationId,
  spec: z.object({ provider: z.literal("openrouter"), id: z.string().min(1) }),
  reference: generationId,
  fallback: z.int().nonnegative().transform(microUsd),
});
const stoppedTimer = deferredStoppedCharge.extend({ deadline: z.int().positive() });

type ReserveResult =
  | { kind: "reserved"; reservation: Reservation }
  | { kind: "spend_limit"; scope: SpendLimitError["scope"] }
  | { kind: "insufficient_funds" }
  | { kind: "plan_inactive" }
  | { kind: "sandbox_limit"; limit: number }
  | { kind: "tool_limit"; limit: number }
  | { kind: "job_limit"; cap: MicroUsd }
  | { kind: "not_installed" };

const timerCallbacks = {
  clock: "fireSchedule",
  cadence: "fireCadence",
  job: "fireJob",
} as const satisfies Record<TimerKind, string>;

/** Whether a member's task may start, answered before anything is reserved. */
export type TaskAdmission =
  { kind: "ok" } | { kind: "plan_inactive" } | { kind: "no_key" } | { kind: "not_installed" };

const admissionRefusals = {
  plan_inactive: "plan_inactive",
  no_key: "no_model_key",
  not_installed: "unavailable",
} as const;

const alwaysAllowRequest = z.object({
  workspaceId,
  actor: mcpActor,
  connectionId,
  tool: z.string().min(1).max(128),
  args: mcpToolRequest.shape.args,
});
const alwaysAllowClick = alwaysAllowRequest.extend({ expiresAt: z.int(), id: z.string().min(1) });
const alwaysAllowSetting = z.object({ workspaceId, setBy: memberId, shown: z.boolean() });
const chosenMembersChange = z.object({
  workspaceId,
  setBy: memberId,
  members: chosenMembersInput.nullable(),
});

const receiptRequest = z.object({ workspaceId, taskId });
const tokenCount = z
  .object({ input: z.int().nonnegative(), output: z.int().nonnegative() })
  .optional();
const setupSlackEventKey = "setup:slack-event-received";
const setupSlackEventTimeKey = "setup:slack-event-received-at";

const browserClaimsKey = "open-browsers";
const browserClaims = z.array(z.object({ id: reservationId, expiresAt: z.int() })).default([]);

async function openBrowsers(storage: DurableObjectTransaction) {
  const claims = browserClaims.parse(await storage.get(browserClaimsKey));
  return claims.filter(({ expiresAt }) => expiresAt > Date.now());
}

export class WorkspaceAgent extends Agent<Env> {
  private services?: {
    billing: WorkspaceBilling;
    logger: Logger;
    lookupStoppedUsage: (id: string) => ReturnType<typeof lookupGeneration>;
  };
  private planUrl: string | undefined;
  private spending?: { ledger: WorkspaceLedger; limits: WorkspaceLimits; notices: SpendNotices };
  private memory?: WorkspaceMemory;
  private knowledge?: KnowledgeRuntime;
  private viewed?: WorkspaceContext;
  private activity?: WorkspaceActivity;
  private readonly config = agentConfig(this.env);
  private readonly logger = agentLogger(this.config.LOG_LEVEL);
  private readonly audit = new WorkspaceAudit(this.ctx.storage, this.logger);
  private schedules?: WorkspaceSchedules;
  private integrations?: WorkspaceMcp;
  private mcpState?: {
    store: McpStore;
    crypto: McpCrypto;
    baseUrl: string;
    oauthClients: McpOAuthClients;
  };
  private settings?: {
    home: WorkspaceHome;
    storage: WorkspaceSettings;
    brand: WorkspaceBrand;
    slackAdmin: (member: MemberId) => Promise<boolean>;
    admins: ReturnType<typeof workspaceAdmins>;
    currentOrg: () => Promise<OrgId | undefined>;
  };
  private autoTopUp?: WorkspaceAutoTopUp;
  private api?: WorkspaceApi;
  private pages?: WorkspacePages;
  private skills?: WorkspaceSkills;
  private readonly wipe = new WorkspaceWipe(this.ctx.storage);
  private wipeDeps?: Parameters<WorkspaceWipe["tick"]>[0];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs before SDK lifecycle startup. The pinned manager's default restore
    // discards the transport fetch callback, so Carl registers on demand.
    this.mcp.restoreConnectionsFromStorage = () => Promise.resolve();
  }

  override async onStart() {
    const account = workspaceId.parse(this.name);
    const { config, logger } = this;
    const mode = modeServices(this.env, config);
    const chat = new SlackChatPlatform(
      { botToken: async (workspace) => (await mode.credentials(workspace)).token },
      logger,
    );
    const memory = new WorkspaceMemory(this.sql.bind(this));
    this.memory = memory;
    this.viewed = new WorkspaceContext(this.sql.bind(this));
    this.activity = new WorkspaceActivity(this.sql.bind(this), this.ctx.storage);
    const admins = workspaceAdmins({
      workspaceId: account,
      chat,
      installer: () => mode.installer(account),
      logger,
    });
    this.skills = new WorkspaceSkills({
      storage: this.ctx.storage,
      isAdmin: (member) => admins.isAdmin(member),
      admins: () => admins.list(),
      notify: (member, text) => chat.postDirectMessage(account, member, text),
      audit: this.audit.setting,
      logger,
    });
    let unreadIdentity:
      { token: string; value: Awaited<ReturnType<SlackChannels["identity"]>> } | undefined;
    this.schedules = new WorkspaceSchedules(this.sql.bind(this), this.ctx.storage, account, {
      logger,
      audit: this.audit.setting,
      unread: {
        read: async (schedule, ref, oldest, inclusive) => {
          const { token, orgId } = await mode.credentials(account);
          if ((orgId ?? null) !== schedule.orgId) throw new NotInstalledError();
          if (unreadIdentity?.token !== token) {
            const value = await new SlackChannels(token).identity();
            if (value.team_id !== account) throw new NotInstalledError();
            unreadIdentity = { token, value };
          }
          const slack = new SlackChatPlatform({ botToken: () => Promise.resolve(token) }, logger);
          const page = await slack.readThreadSignals(ref, oldest, inclusive);
          return {
            botUserId: unreadIdentity.value.user_id,
            botId: unreadIdentity.value.bot_id,
            page,
          };
        },
        send: async (schedule, text, claim) => {
          const { token, orgId } = await mode.credentials(account);
          if ((orgId ?? null) !== schedule.orgId) throw new NotInstalledError();
          const slack = new SlackChatPlatform({ botToken: () => Promise.resolve(token) }, logger);
          await slack.postScheduleCheckIn(account, schedule.creator, text, async () => {
            const current = await mode.credentials(account);
            if ((current.orgId ?? null) !== schedule.orgId || current.token !== token)
              throw new NotInstalledError();
            return claim();
          });
        },
      },
      followers: {
        connectionError: ({ channelId, connectionIds, orgId: org }) => {
          const orgId = org ?? undefined;
          if (connectionIds.some((id) => this.integrations?.isPrivateConnection(id, orgId)))
            return "You can't follow a schedule that uses a private connection.";
          if (channelId.startsWith("D")) return "You can't follow a schedule that posts to a DM.";
          if (connectionIds.some((id) => !this.integrations?.connectionName(id, orgId)))
            return "Carl couldn't verify this schedule's connections.";
        },
        check: async (schedule, member) => {
          const { token, orgId } = await mode.credentials(account);
          if ((orgId ?? null) !== schedule.orgId) return null;
          const slack = new SlackChatPlatform({ botToken: () => Promise.resolve(token) }, logger);
          if (!(await slack.isFullWorkspaceMember(account, member))) return null;
          if (!(await this.mayUseCarl(account, member))) return null;
          const { channelId, creator } = schedule;
          const canAccess = channelId.startsWith("D")
            ? member === creator && (await new SlackChannels(token).openDm(member)) === channelId
            : await slack.canAccessChannel(account, channelId, member, { channelOnly: true });
          if (!canAccess || ((await mode.credentials(account)).orgId ?? null) !== schedule.orgId)
            return null;
          return {
            send: (text, format) =>
              slack.postDirectMessage(
                account,
                member,
                text,
                format === "slack" ? undefined : "markdown",
              ),
          };
        },
      },
      slackChannelError: async (owner, channelId) => {
        const role = await chat.memberRole(account, owner.memberId);
        if (role !== "admin" && role !== "member")
          return "Only verified workspace members can create Slack message schedules.";
        try {
          const { orgId, token } = await mode.credentials(account);
          if (orgId !== owner.orgId) return "Carl couldn't verify this Slack installation.";
          const channel = await new SlackChannels(token).info(channelId);
          if (channel?.id !== channelId || channel.is_ext_shared)
            return "Choose a public channel in this workspace.";
          if (!channel.is_member) return "Invite Carl to that channel first.";
        } catch (error) {
          logger.warn("schedule.slack.channel_lookup_failed", {
            workspaceId: account,
            channelId,
            code: errorCode(error),
          });
          return "Carl couldn't verify that channel. Choose a public channel in this workspace and invite Carl.";
        }
      },
      deactivated: (member) => chat.isDeactivated(account, member),
      mayUse: (member) => this.mayUseCarl(account, member),
      role: (member) => chat.memberRole(account, member),
      connectionError: async ({ channelId, memberId }, orgId, ids) => {
        const route = await this.mcpScheduleRoute({
          actor: { memberId, orgId },
          connectionIds: ids,
        });
        if (route.kind === "refused") return route.message;
        if (route.kind === "none") return "The schedule's connections are unavailable.";
        const personal = route.connections.find((connection) => connection.private);
        if (personal && !channelId.startsWith("D"))
          return `${escapeSlack(personal.name)} is a private connection. Schedule results must go to your DM with Carl.`;
      },
      notifyAdmins: async (schedule, why) => {
        const { id, creator, status } = schedule;
        try {
          const recipients = (await admins.list())
            .filter((member) => member !== creator)
            .slice(0, 5);
          const kind = schedule.job ? "job" : "schedule";
          let action = `Recreate or ${schedule.job ? "end" : "delete"} the ${kind}.`;
          if (
            status !== "done" &&
            !schedule.job &&
            !schedule.channelId.startsWith("D") &&
            !schedule.connectionIds.some((id) =>
              this.integrations?.isPrivateConnection(id, schedule.orgId ?? undefined),
            )
          ) {
            const access = await Promise.allSettled(
              recipients.map((member) =>
                chat.canAccessChannel(account, schedule.channelId, member),
              ),
            );
            if (access.some((result) => result.status === "fulfilled" && result.value))
              action = `Offer it to another member with \`schedule ${id} handover @member\`.`;
          }
          const outcome =
            status === "done"
              ? `Carl skipped a run of finished ${kind} ${id}`
              : `Carl paused ${kind} ${id}`;
          const text = `${outcome} because its owner ${why}. ${action}`;
          for (const member of recipients) {
            try {
              await chat.postDirectMessage(account, member, text);
            } catch (error) {
              logger.warn("schedule.deactivation.dm_failed", { code: errorCode(error) });
            }
          }
        } catch (error) {
          logger.warn("schedule.deactivation.admins_failed", { code: errorCode(error) });
        }
      },
      canManage: (member) => admins.isAdmin(member),
      validateRecipient: async (schedule, member) => {
        try {
          if (((await mode.credentials(account)).orgId ?? null) !== schedule.orgId)
            return "This schedule belongs to a different organization.";
          if (
            schedule.connectionIds.some((id) =>
              this.integrations?.isPrivateConnection(id, schedule.orgId ?? undefined),
            )
          )
            return "Schedules that use a private connection cannot be handed over.";
          if (schedule.channelId.startsWith("D"))
            return "Schedules that post to the owner's DM cannot be handed over.";
          if (!(await chat.isFullWorkspaceMember(account, member)))
            return "The recipient must be an active full member of this Slack workspace.";
          if (!(await this.mayUseCarl(account, member)))
            return "A workspace admin hasn't let the recipient use Carl.";
          if (schedule.connectionIds.length) {
            const selected = await this.mcpTools({
              actor: { memberId: member, orgId: schedule.orgId ?? undefined },
              connectionIds: schedule.connectionIds,
            });
            const missing = schedule.connectionIds.find(
              (id) => !selected.tools.some((tool) => tool.connectionId === id),
            );
            if (missing) return `The recipient cannot use connection \`${missing}\`.`;
            if (selected.private)
              return "Schedules that use a private connection cannot be handed over.";
          }
          if (((await mode.credentials(account)).orgId ?? null) !== schedule.orgId)
            return "This schedule belongs to a different organization.";
          if (!(await chat.canAccessChannel(account, schedule.channelId, member)))
            return "I couldn't verify that the recipient can access the destination channel.";
        } catch (error) {
          logger.warn("schedule.handover.validation_failed", { code: errorCode(error) });
          if (slackErrorCode(error) === "missing_scope")
            return "Carl lacks the Slack permissions needed to verify access to this destination. This schedule cannot be handed over.";
          return "I couldn't verify the recipient's access. Try again later.";
        }
      },
      sendOffer: async (schedule, member, offerId, beforePost) => {
        const chosen = await this.threadModel(account);
        const model = schedule.model ??
          chosen.model ?? { provider: config.MODEL_PROVIDER, id: config.MODEL_ID };
        return chat.postHandoverOffer(
          account,
          member,
          handoverDetails(
            schedule,
            member,
            model,
            config.MAX_OUTPUT_TOKENS,
            this.scheduleConnectionNames(schedule.connectionIds, schedule.orgId),
          ),
          schedule.prompt,
          `${schedule.id}:${offerId}`,
          beforePost,
        );
      },
      sendDm: (member, text) => chat.postDirectMessage(account, member, text),
      background: (work) => {
        this.ctx.waitUntil(work);
      },
      modelPolicy: async (member) => {
        const role = await chat.memberRole(account, member);
        if (role === "lookup_failed") return { role };
        const { choices, model } = await this.threadModel(account);
        const defaultModel = model ?? { provider: config.MODEL_PROVIDER, id: config.MODEL_ID };
        return { role, choices, defaultModel };
      },
      jobSpend: (owner, id) => this.spendFor(account).ledger.spentOn(owner, `schedule:${id}:`),
      arm: async (payload, timer) =>
        (
          await this.schedule(new Date(payload.occurrence), timerCallbacks[timer], payload, {
            idempotent: true,
            retry: { maxAttempts: 3 },
          })
        ).id,
      paused: () => carlPaused(this.env),
      cancel: (id) => this.cancelSchedule(id),
      enqueue: async (job) => {
        await this.retry(() => this.env.CARL_JOBS.send(job), { maxAttempts: 3 });
      },
      notify: async (report, schedule, paused, anchorTs) => {
        const credentials = await mode.credentials(account);
        if ((credentials.orgId ?? null) !== schedule.orgId) return;
        const chat = new SlackChatPlatform(
          { botToken: () => Promise.resolve(credentials.token) },
          logger,
        );
        await sendScheduleNotice(chat, report, schedule, paused, anchorTs);
      },
    });
    const currentOrg = async () => (await mode.credentials(account)).orgId;
    const ledger = new WorkspaceLedger(account, this.sql.bind(this));
    const limits = new WorkspaceLimits(this.sql.bind(this), mode.defaultMemberLimit);
    const limitFor = (member: MemberId) => limits.memberLimit(member);
    const billing = mode.billing({
      workspaceId: account,
      workspaceLedger: ledger,
      memberLimit: limitFor,
      storage: this.ctx.storage,
      logger,
    });
    this.planUrl = mode.topUpUrl;
    // Throws when the entry can't be saved, so a change and its entry succeed or fail together.
    const auditOrFail: RecordSetting = (org, actor, detail) => {
      const entry = { id: crypto.randomUUID(), at: Date.now(), actor, detail, link: null };
      this.audit.record(org, entry);
    };
    // Also without an address for pages, so pages from before still expire and are deleted.
    this.pages = new WorkspacePages({
      storage: this.ctx.storage,
      workspace: account,
      pagesUrl: config.pagesUrl,
      signIn: config.CARL_MODE === "hosted",
      currentOrg,
      mayOpen: async (member) => {
        const role = await chat.memberRole(account, member);
        return (role === "admin" || role === "member") && this.mayUseCarl(account, member);
      },
      isPublicChannel: async (channelId) => {
        try {
          const channel = await new SlackChannels((await mode.credentials(account)).token).info(
            channelId,
          );
          return channel?.id === channelId && channel.is_ext_shared !== true;
        } catch (error) {
          logger.warn("pages.channel.lookup_failed", { code: errorCode(error) });
          return false;
        }
      },
      audit: auditOrFail,
    });
    this.api = new WorkspaceApi({
      storage: this.ctx.storage,
      workspace: account,
      logger,
      currentOrg,
      audit: auditOrFail,
      role: (member) => chat.memberRole(account, member),
      mayUse: (member) => this.mayUseCarl(account, member),
      refusal: async () => {
        if (carlPaused(this.env)) return "paused";
        const { kind } = await this.admit(account);
        if (kind !== "ok") return admissionRefusals[kind];
      },
      openThread: async (member, text) => {
        const { token } = await mode.credentials(account);
        const channelId = await new SlackChannels(token).openDm(member);
        const ref = { workspaceId: account, channelId, threadTs: "" };
        return { channelId, threadTs: await chat.postMessage(ref, text) };
      },
      enqueue: async (job) => {
        await this.env.CARL_JOBS.send(job);
      },
      stop: async (ref, task) => {
        const thread = await getAgentByName(this.env.THREAD_AGENT, threadAgentName(ref));
        return thread.stopApiTask(ref, task);
      },
      tokens: async (task) => (await billing.receipt(task))?.tokens,
    });
    this.spending = {
      ledger,
      limits,
      notices: new SpendNotices({
        sql: this.sql.bind(this),
        logger,
        budget: (now) => billing.budget(now),
        report: async (now) =>
          weeklyUsage(await ledger.entries(account, reportWindow(now)), now, limitFor),
        admins: () => admins.list(),
        send: (member, text) => chat.postDirectMessage(account, member, text),
      }),
    };
    this.services = {
      billing,
      logger,
      lookupStoppedUsage: (id) =>
        config.OPENROUTER_API_KEY
          ? lookupGeneration(fetch, config.OPENROUTER_API_KEY, id)
          : Promise.resolve(undefined),
    };
    const storage = this.ctx.storage;
    this.knowledge = new KnowledgeRuntime({
      workspace: account,
      storage,
      config,
      logger,
      audit: this.audit.setting,
      install: () => mode.learningInstall(account),
      // A wipe also covers history Carl would read again.
      since: () => this.wipe.doneAt(),
      model: new KnowledgeModel({
        storage,
        logger,
        workspaceId: account,
        paused: () => carlPaused(this.env),
        models: mode.models(),
        spec: { provider: config.MODEL_PROVIDER, id: config.KNOWLEDGE_MODEL_ID ?? config.MODEL_ID },
        // On its own key a workspace learns on that key, never on Carl's keys or credits.
        ownKey: async () => {
          const chosen = await this.settingsFor(account).home.threadModel();
          if (!chosen.ownKey) return undefined;
          if (!chosen.model) return "no_key";
          return {
            models: mode.models(undefined, chosen.keys, true),
            spec: { provider: chosen.model.provider, id: chosen.model.id },
          };
        },
        billing: {
          reserve: (request, org, id, ownKey) => this.reserve(request, org, id, ownKey),
          close: (id, org, actual) => this.closeReservation(id, actual, org),
        },
      }),
    });
    if (config.mcp) {
      const { baseUrl, secret, allowPrivate } = config.mcp;
      const oauthClients = oauthClientsFor(config.mcp.oauthClients, account);
      const store = new McpStore(this.ctx.storage);
      const cipher = new McpCrypto(secret);
      this.mcpState = { store, crypto: cipher, baseUrl, oauthClients };
      this.integrations = new WorkspaceMcp({
        workspace: account,
        baseUrl,
        allowPrivate,
        hosted: config.CARL_MODE === "hosted",
        oauthClients,
        store,
        crypto: cipher,
        logger,
        chat,
        currentOrg,
        audit: this.audit.setting,
        rest: new RestClient(store, cipher, allowPrivate),
        webUrl: config.CARL_MODE === "hosted" ? config.CARL_WEB_URL : undefined,
        client: new WorkspaceMcpClient(
          this.mcp,
          store,
          allowPrivate,
          (row) =>
            this.createMcpOAuthProvider(
              (row.preset && mcpPresets[row.preset].oauthClient) ||
                store.credential(row.id, "oauth-app")
                ? mcpSharedCallbackUrl(baseUrl)
                : mcpCallbackUrl(baseUrl, account),
            ),
          logger,
        ),
      });
    }
    const settings = new WorkspaceSettings(this.sql.bind(this));
    this.settings = {
      storage: settings,
      brand: new WorkspaceBrand(this.sql.bind(this)),
      slackAdmin: (member) =>
        chat.isWorkspaceAdmin(account, member).catch((error: unknown) => {
          logger.warn("admins.lookup_failed", { code: errorCode(error) });
          return false;
        }),
      admins,
      currentOrg,
      home: new WorkspaceHome({
        workspace: account,
        hosted: config.CARL_MODE === "hosted",
        configuredModel: { provider: config.MODEL_PROVIDER, id: config.MODEL_ID },
        environmentKeys: {
          anthropic: Boolean(config.ANTHROPIC_API_KEY),
          bedrock: bedrockCredentials(config) !== undefined,
          google: Boolean(config.GOOGLE_GENERATIVE_AI_API_KEY),
          openai: Boolean(config.OPENAI_API_KEY),
          openrouter: config.CARL_MODE !== "hosted" && Boolean(config.OPENROUTER_API_KEY),
        },
        settings,
        crypto: config.secretsKey === undefined ? undefined : new McpCrypto(config.secretsKey),
        memory,
        connections: (org, member, admin) => this.integrations?.homeConnections(org, member, admin),
        connectionsUrl:
          config.CARL_MODE === "hosted" && config.CARL_WEB_URL
            ? `${new URL("/app/connections", config.CARL_WEB_URL).href}?team=${account}`
            : undefined,
        presetsNotSetUp: mcpPreset.options.filter((preset) =>
          presetNotSetUp(preset, oauthClientsFor(config.mcp?.oauthClients ?? {}, account)),
        ),
        githubDelivery:
          config.CARL_MODE !== "hosted" && config.GITHUB_WEBHOOK_SECRET
            ? () => readGitHubDelivery(this.ctx.storage)
            : undefined,
        github: Boolean(
          this.env.CODE_SANDBOX &&
          config.GITHUB_APP_ID &&
          config.GITHUB_APP_PRIVATE_KEY &&
          config.GITHUB_APP_SLUG,
        ),
        currentOrg,
        audit: this.audit.setting,
        access: mode.access,
        sandboxDailyCap: config.CARL_MODE === "hosted" ? config.BYOK_SANDBOX_DAILY_CAP : undefined,
        feeBps: config.CARL_MODE === "hosted" ? config.CARL_FEE_BPS : undefined,
        logger,
      }),
    };
    if (mode.autoTopUps) {
      this.autoTopUp = new WorkspaceAutoTopUp({
        store: mode.autoTopUps,
        currentOrg: async () => (await mode.credentials(account)).orgId,
        dashboardUrl: mode.topUpUrl && `${mode.topUpUrl}#auto-top-up`,
        logger,
      });
    }
    this.sql`CREATE TABLE IF NOT EXISTS event_claims (
      event_id TEXT PRIMARY KEY NOT NULL,
      claimed_at INTEGER NOT NULL,
      delivery_id TEXT
    )`;
    if (!this.sql`PRAGMA table_info(event_claims)`.some(({ name }) => name === "delivery_id")) {
      this.sql`ALTER TABLE event_claims ADD COLUMN delivery_id TEXT`;
    }
    // A rolled-back worker renews expired claims by updating only claimed_at.
    // Fresh claims use INSERT OR REPLACE, so this trigger only clears legacy renewals.
    this.sql`CREATE TRIGGER IF NOT EXISTS event_claims_clear_delivery
      AFTER UPDATE OF claimed_at ON event_claims WHEN NEW.delivery_id IS NOT NULL
      BEGIN
        UPDATE event_claims SET delivery_id = NULL WHERE event_id = NEW.event_id;
      END`;
    await this.schedule("0 * * * *", "cleanupClaims");
    // Mondays 15:00 UTC. Cron schedules dedupe by callback, expression and payload.
    await this.schedule("0 15 * * 1", "weeklyUsageReport", undefined, { idempotent: true });
    const disarm = async () => {
      for (const { id, callback } of await this.listSchedules())
        if (callback === "tickWipe") await this.cancelSchedule(id);
    };
    const arm = async () => {
      await this.scheduleEvery(wipeTickSeconds, "tickWipe");
    };
    const hosted = mode.wipe;
    this.wipeDeps = {
      storage,
      logger,
      arm,
      disarm,
      isAdmin: (member) => admins.isAdmin(member),
      currentOrg,
      notifyAdmins: async (text) => {
        try {
          for (const member of await admins.list())
            await chat.postDirectMessage(account, member, text);
        } catch (error) {
          logger.warn("wipe.notice_failed", { code: errorCode(error) });
        }
      },
      name: async () => {
        const { token } = await mode.credentials(account);
        return (await new SlackChannels(token).identity()).team ?? account;
      },
      hosted: hosted && {
        billing: (org) => hosted.billing(account, org),
        installedOrg: () => hosted.installedOrg(account),
        remove: (org, startedAt) => hosted.remove(account, org, startedAt),
      },
      audit: (org, member, action) => {
        this.audit.setting(org, member, { kind: "wipe", action });
      },
      earlierThreads: () => this.earlierThreads(),
      wipeThread: async (name) => {
        await (await getAgentByName(this.env.THREAD_AGENT, name)).wipe();
      },
      closeReservations: () => this.closeReservations(),
      restart: async () => {
        await this.mcp.closeAllConnections();
        await this.onStart();
      },
    };
    // A wipe that was waiting or running when this object stopped carries on.
    if (this.wipe.state()) await arm();
  }

  wipePreview(workspace: WorkspaceId, member: MemberId) {
    return this.wipe.preview(memberId.parse(member), this.wipeFor(workspace));
  }

  requestWipe(workspace: WorkspaceId, member: MemberId, typed: string) {
    return this.wipe.request(
      memberId.parse(member),
      z.string().max(200).parse(typed),
      this.wipeFor(workspace),
    );
  }

  cancelWipe(workspace: WorkspaceId, member: MemberId) {
    return this.wipe.cancel(memberId.parse(member), this.wipeFor(workspace));
  }

  async tickWipe() {
    await this.wipe.tick(this.wipeFor(workspaceId.parse(this.name)));
  }

  enterThread(name: string, at?: number) {
    return this.wipe.enter(z.string().min(1).max(512).parse(name), z.number().optional().parse(at));
  }

  private wipeFor(workspace: WorkspaceId) {
    return this.owned(workspace, this.wipeDeps, "Workspace wipe");
  }

  /** Threads known from before Carl listed them: recent tasks and scheduled task threads. */
  private earlierThreads() {
    const rows = z.array(z.object({ channel: z.string(), thread: z.string() })).parse(
      this.sql`SELECT channel_id AS channel, COALESCE(thread_ts, 'schedule-' || id) AS thread
          FROM schedules
          UNION SELECT s.channel_id, r.anchor_ts FROM schedule_runs AS r
            JOIN schedules AS s ON s.id = r.schedule_id WHERE r.anchor_ts IS NOT NULL`,
    );
    const recent = z
      .array(z.object({ channel: z.string(), link: z.string() }))
      .parse(this.sql`SELECT channel_id AS channel, link FROM activity WHERE link IS NOT NULL`);
    for (const { channel, link } of recent) {
      const thread = permalinkThread(link);
      if (thread) rows.push({ channel, thread });
    }
    return rows.map(({ channel, thread }) =>
      threadAgentName({
        workspaceId: workspaceId.parse(this.name),
        channelId: channel,
        threadTs: thread,
      }),
    );
  }

  private async closeReservations() {
    for (const { callback, payload } of await this.listSchedules()) {
      if (callback !== "finishStoppedCharge") continue;
      const { reservationId: id, fallback } = stoppedTimer.parse(payload);
      await this.closeReservation(id, fallback);
    }
    const open = await this.ctx.storage.list({ prefix: reservationKeyPrefix });
    for (const key of open.keys())
      await this.closeReservation(reservationId.parse(key.slice(reservationKeyPrefix.length)));
  }

  /** Settles a reservation still open at `actual`, or releases it when the cost is unknown. */
  private async closeReservation(id: ReservationId, actual?: MicroUsd, org?: OrgId) {
    const { billing } = this.ready();
    const original = await billing.accountForReservation(id, org);
    if (!original) return;
    const rows = await original.ledger.entries(original.account, { reservationId: id });
    if (
      rows.some((row) => row.kind === "reserve") &&
      !rows.some((row) => row.kind === "settle" || row.kind === "release")
    ) {
      if (actual === undefined) await this.release(id, org);
      else await this.settle(id, actual, org);
    } else {
      await billing.forget(id);
    }
  }

  override createMcpOAuthProvider(callbackUrl: string) {
    const state = this.mcpState;
    if (!state) throw new ConfigError(["CARL_AGENT_URL", "MCP_TOKEN_ENCRYPTION_KEY"]);
    const metadata = mcpClientUrl(state.baseUrl, this.name);
    return new EncryptedMcpOAuthProvider(
      this.ctx.storage,
      this.name,
      callbackUrl,
      metadata.protocol === "https:" ? metadata.href : undefined,
      state.crypto,
      (id) =>
        state.store.get(id)?.auth === "bearer"
          ? async () => {
              const sealed = state.store.credential(id, "bearer");
              return sealed === undefined
                ? undefined
                : state.crypto.open(this.name, id, "bearer", sealed);
            }
          : undefined,
      async (id) => {
        const row = state.store.get(id);
        if (!row) return;
        if (row.preset) return preRegisteredSignIn(row.preset, state.oauthClients);
        const sealed = state.store.credential(id, "oauth-app");
        if (!sealed) return;
        const client = mcpOwnApp.parse(
          JSON.parse(
            await state.crypto.open(row.workspace_id, id, ownAppPurpose(row.org_id), sealed),
          ),
        );
        return { client, scopes: client.scopes ? client.scopes.split(/ +/) : undefined };
      },
      (id) => {
        const preset = state.store.get(id)?.preset;
        return preset ? mcpPresets[preset] : undefined;
      },
    );
  }

  /** The web app's Connections page. Callers check the workspace belongs to the actor's org. */
  async mcpWebConnections(actor: McpActor): Promise<WebConnections> {
    return (
      (await this.integrations?.webConnections(actor)) ?? {
        role: "ineligible",
        connections: [],
        notSetUp: [],
      }
    );
  }

  mcpWebDetail(actor: McpActor, id: string) {
    return this.integrations?.webDetail(actor, id);
  }

  async mcpWebCommand(request: WebCommandRequest): Promise<WebCommandResult> {
    return (
      (await this.integrations?.formCommand(request, "web")) ?? {
        kind: "message",
        text: mcpSetupRequired,
      }
    );
  }

  async mcpHomeConnect(request: WebCommandRequest): Promise<WebCommandResult> {
    if (agentConfig(this.env).CARL_MODE === "selfhost" && this.integrations)
      return this.integrations.formCommand(request, "home");
    return { kind: "message", text: mcpSetupRequired };
  }

  async mcpCommand(request: z.input<typeof commandRequest>) {
    return (
      (await this.integrations?.command(request)) ?? {
        text: mcpSetupRequired,
        acknowledgment: undefined,
      }
    );
  }

  async mcpTools(request: Selection) {
    return (
      (await this.integrations?.select(request)) ?? {
        selected: false,
        tools: [],
        private: false,
        notices: [],
        catalog: [],
      }
    );
  }

  async mcpScheduleRoute(request: ScheduleRouteRequest): Promise<RouteResult> {
    return (
      (await this.integrations?.scheduleRoute(request)) ??
      (request.connectionIds?.length
        ? { kind: "refused", message: mcpSetupRequired }
        : { kind: "none" })
    );
  }

  async offerAlwaysAllow(raw: z.input<typeof alwaysAllowRequest>) {
    const request = alwaysAllowRequest.parse(raw);
    const settings = this.settingsFor(request.workspaceId);
    return (
      (await settings.currentOrg()) === request.actor.orgId &&
      settings.storage.alwaysAllowShown() &&
      Boolean(
        this.integrations?.alwaysAllowCandidate(
          request.actor,
          request.connectionId,
          request.tool,
          request.args,
        ),
      )
    );
  }

  async grantAlwaysAllow(raw: z.input<typeof alwaysAllowClick>) {
    const request = alwaysAllowClick.parse(raw);
    const settings = this.settingsFor(request.workspaceId);
    if (!(await settings.slackAdmin(request.actor.memberId))) return "admin_required";
    if ((await settings.currentOrg()) !== request.actor.orgId) return "unavailable";
    if (Date.now() >= request.expiresAt) return "expired";
    if (!settings.storage.alwaysAllowShown()) return "hidden";
    const integration = this.integrations;
    const row = integration?.alwaysAllowCandidate(
      request.actor,
      request.connectionId,
      request.tool,
      request.args,
    );
    if (!integration || !row) return "unavailable";
    const id = `always:${request.id}`;
    return this.ctx.storage.transactionSync(() => {
      // The queue can deliver one click twice. An admin may have cleared its grant in between.
      if (this.audit.has(id))
        return integration.isAlwaysAllowed(row, request.tool) ? "saved" : "revoked";
      return integration.saveAlwaysAllow(row, request.tool, request.actor, (org, actor, detail) => {
        this.audit.record(org, { id, actor, detail, at: Date.now(), link: null });
      });
    });
  }

  async dashboardAlwaysAllow(workspace: WorkspaceId, member: MemberId) {
    const settings = this.settingsFor(workspaceId.parse(workspace));
    if (await settings.slackAdmin(memberId.parse(member)))
      return settings.storage.alwaysAllowShown();
  }

  async setAlwaysAllow(raw: z.input<typeof alwaysAllowSetting>) {
    const { workspaceId: workspace, setBy, shown } = alwaysAllowSetting.parse(raw);
    const settings = this.settingsFor(workspace);
    if (!(await settings.slackAdmin(setBy))) return false;
    const org = await settings.currentOrg();
    this.ctx.storage.transactionSync(() => {
      if (settings.storage.alwaysAllowShown() === shown) return;
      const at = Date.now();
      settings.storage.setAlwaysAllowShown(shown, setBy, at);
      this.audit.record(org, {
        id: crypto.randomUUID(),
        actor: setBy,
        at,
        link: null,
        detail: { kind: "always_allow_button", shown },
      });
    });
    return true;
  }

  /** Whether an admin's choice lets this member use Carl (ADR 0058). Admins always may. */
  async mayUseCarl(workspace: WorkspaceId, member: MemberId): Promise<boolean> {
    const settings = this.settingsFor(workspaceId.parse(workspace));
    const chosen = settings.storage.chosenMembers();
    return chosen === null || chosen.includes(member) || (await settings.admins.isAdmin(member));
  }

  chosenMembers(workspace: WorkspaceId) {
    return this.settingsFor(workspaceId.parse(workspace)).storage.chosenMembers();
  }

  async setChosenMembers(raw: z.input<typeof chosenMembersChange>) {
    const { workspaceId: workspace, setBy, members } = chosenMembersChange.parse(raw);
    const settings = this.settingsFor(workspace);
    if (!(await settings.admins.isAdmin(setBy))) return false;
    const org = await settings.currentOrg();
    this.ctx.storage.transactionSync(() => {
      const unique = members && [...new Set(members)].sort();
      const before = settings.storage.chosenMembers();
      if (JSON.stringify(unique) === JSON.stringify(before)) return;
      const at = Date.now();
      settings.storage.setChosenMembers(unique, setBy, at);
      this.audit.record(org, {
        id: crypto.randomUUID(),
        actor: setBy,
        at,
        link: null,
        detail: { kind: "member_access", chosen: unique?.length ?? null },
      });
    });
    return true;
  }

  /** True once a day for each refused member, who then gets one note. */
  claimRefusalNote(member: MemberId, workspace: WorkspaceId): boolean {
    return this.claim(`refusal-note:${member}`, workspace, claimTtlMs) === "claimed";
  }

  async callMcpTool(request: McpToolRequest) {
    return (
      (await this.integrations?.call(request)) ?? {
        ok: false,
        code: "unconfigured",
        message: mcpSetupRequired,
      }
    );
  }

  async searchMcpTools(request: McpSearchRequest): Promise<McpSearchResult> {
    return (await this.integrations?.search(request)) ?? { ok: false, message: mcpSetupRequired };
  }

  /** Refreshes tool lists that searches found stale. Call it after a task has replied. */
  async refreshMcpTools() {
    await this.integrations?.refreshStale();
  }

  async mcpConnectLink(request: Request, token: string) {
    return (await this.integrations?.connectLink(request, token)) ?? connectLinkExpired();
  }

  async mcpCallback(request: Request) {
    return (
      (await this.integrations?.callback(request)) ??
      callbackRejected(this.logger, "not_configured")
    );
  }

  /** False for a duplicate, and for an event a workspace wipe has passed. */
  claimEvent(
    eventId: string,
    workspace: WorkspaceId,
    delivery: { deliveryId?: string; attempts?: number; sentAt?: number } = {},
  ): boolean {
    if (this.wipe.blocks(delivery.sentAt)) return false;
    const attemptCount = deliveryAttempts.parse(delivery.attempts);
    const result = this.claim(
      eventIdentifier.parse(eventId),
      workspace,
      claimTtlMs,
      claimDeliveryId.parse(delivery.deliveryId) ?? null,
    );
    if (result === "reclaimed") {
      this.logger.info("event.reclaimed", {
        eventId,
        workspaceId: workspace,
        attempts: attemptCount,
      });
    }
    return result !== "duplicate";
  }

  claimDropNotice(key: string, workspace: WorkspaceId): boolean {
    return (
      this.claim(`${dropNoticePrefix}${eventIdentifier.parse(key)}`, workspace, dropNoticeTtlMs) ===
      "claimed"
    );
  }

  private claim(
    key: string,
    workspace: WorkspaceId,
    ttlMs: number,
    deliveryId: string | null = null,
  ) {
    if (workspaceId.parse(workspace) !== this.name) {
      throw new ValidationError("Event workspace does not match this agent");
    }
    const now = Date.now();
    const rows = this.sql`INSERT OR REPLACE INTO event_claims (event_id, claimed_at, delivery_id)
      SELECT ${key}, ${now}, ${deliveryId} WHERE NOT EXISTS (
        SELECT 1 FROM event_claims WHERE event_id = ${key} AND claimed_at > ${now - ttlMs}
      ) RETURNING event_id`;
    if (rows.length === 1) return "claimed";
    if (deliveryId === null) return "duplicate";
    const owned = this.sql`SELECT event_id FROM event_claims
      WHERE event_id = ${key} AND delivery_id = ${deliveryId}`;
    return owned.length === 1 ? "reclaimed" : "duplicate";
  }

  /** Lets the queue retry an event whose run failed before Carl could reply. */
  releaseEvent(eventId: string, workspace: WorkspaceId, deliveryId?: string) {
    if (workspaceId.parse(workspace) !== this.name) {
      throw new ValidationError("Event workspace does not match this agent");
    }
    this.sql`DELETE FROM event_claims WHERE event_id = ${eventIdentifier.parse(eventId)}
      AND delivery_id IS ${claimDeliveryId.parse(deliveryId) ?? null}`;
  }

  async cleanupClaims() {
    const now = Date.now();
    this.sql`DELETE FROM event_claims WHERE claimed_at <= ${now - dropNoticeTtlMs}
      OR (claimed_at <= ${now - claimTtlMs} AND event_id NOT LIKE ${`${dropNoticePrefix}%`})`;
    this.viewed?.cleanup();
    this.activity?.cleanup();
    this.audit.cleanup();
    this.skills?.cleanup();
    this.api?.cleanup();
    this.pages?.cleanup();
    const schedules = this.schedulesFor();
    await schedules.cleanup(now);
    await schedules.unread.cleanup(now);
  }

  saveScheduleDraft(owner: DraftOwner, draft: z.input<typeof draftSchedule>) {
    const scope = draftOwner.parse(owner);
    const value = draftSchedule.parse(draft);
    if (value.threadTs !== null && value.threadTs !== scope.threadTs) {
      throw new ValidationError("Schedule destination does not match the draft thread");
    }
    return this.schedulesFor(scope.workspaceId).saveDraft(scope, value);
  }

  scheduleForEdit(owner: DraftOwner, id: string) {
    const scope = draftOwner.parse(owner);
    const { scheduleId } = scheduleLookup.parse({ workspaceId: scope.workspaceId, scheduleId: id });
    return Promise.resolve(this.schedulesFor(scope.workspaceId).scheduleForEdit(scope, scheduleId));
  }

  saveScheduleEditDraft(owner: DraftOwner, draft: z.input<typeof scheduleEditDraft>) {
    const scope = draftOwner.parse(owner);
    return this.schedulesFor(scope.workspaceId).saveEditDraft(
      scope,
      scheduleEditDraft.parse(draft),
    );
  }

  confirmScheduleDraft(owner: DraftOwner) {
    const scope = draftOwner.parse(owner);
    return this.schedulesFor(scope.workspaceId).confirmDraft(scope);
  }

  createSchedule(request: NewSchedule) {
    const { orgId: org = null, ...parsed } = newSchedule.parse(request);
    return this.schedulesFor(parsed.workspaceId).create(parsed, {
      ...parsed,
      orgId: org,
      threadTs: null,
      endAt: null,
      job: null,
    });
  }

  cancelScheduleDraft(owner: DraftOwner) {
    const scope = draftOwner.parse(owner);
    return this.schedulesFor(scope.workspaceId).cancelDraft(scope);
  }

  listWorkspaceSchedules(scope: ScheduleList) {
    const parsed = scheduleList.parse(scope);
    const store = this.schedulesFor(parsed.workspaceId);
    return Promise.resolve(
      store
        .list(parsed)
        .map((schedule) => ({ ...schedule, followerCount: store.followers.count(schedule) })),
    );
  }

  listFollowedSchedules(raw: z.input<typeof scheduleFollower>) {
    const scope = scheduleFollower.parse(raw);
    return Promise.resolve(this.schedulesFor(scope.workspaceId).followers.list(scope));
  }

  changeScheduleFollow(raw: z.input<typeof scheduleFollowChange>) {
    const request = scheduleFollowChange.parse(raw);
    return this.schedulesFor(request.workspaceId).followers.change(request);
  }

  deliverScheduleFollowers(raw: z.input<typeof scheduleFollowerDelivery>) {
    const request = scheduleFollowerDelivery.parse(raw);
    return this.schedulesFor(request.workspaceId).followers.deliver(request);
  }

  changeSchedule(change: ScheduleChange) {
    const parsed = scheduleChange.parse(change);
    return this.schedulesFor(parsed.workspaceId).change(parsed);
  }

  changeScheduleEndDate(change: ScheduleEndDateChange) {
    const parsed = scheduleEndDateChange.parse(change);
    return this.schedulesFor(parsed.workspaceId).changeEndDate(parsed);
  }

  /** Web schedules have no current Slack channel. Only the creator gets full prompts and links. */
  dashboardSchedules(scope: Omit<ScheduleList, "channelId">) {
    const parsed = scheduleList.parse({ ...scope, channelId: undefined });
    const store = this.schedulesFor(parsed.workspaceId);
    return store
      .list(parsed)
      .map(
        ({
          id,
          creator,
          prompt,
          rule,
          tz,
          status,
          nextFireAt,
          model,
          channelId,
          connectionIds,
          orgId,
          job,
        }) => {
          const own = creator === parsed.memberId;
          return {
            id,
            prompt: own ? prompt : shortSchedulePrompt(prompt),
            schedule: `${job ? "Job. " : ""}${describeSchedule(rule)}`,
            tz,
            status,
            nextFireAt,
            model,
            connections:
              own || !channelId.startsWith("D")
                ? this.scheduleConnectionNames(connectionIds, orgId)
                : [],
            runs: store.recentRuns(id).map(({ permalink, reason, ...run }) => ({
              ...run,
              permalink: own ? permalink : null,
              ...(reason && (own || !channelId.startsWith("D")) && { reason }),
            })),
          };
        },
      );
  }

  private scheduleConnectionNames(ids: string[], orgId: OrgId | null) {
    return ids.map((id) => this.integrations?.connectionName(id, orgId ?? undefined) ?? id);
  }

  recordActivity(raw: ActivityChange) {
    const change = activityChange.parse(raw);
    if (change.workspaceId !== this.name)
      throw new ValidationError("Activity workspace does not match this agent");
    this.activity?.record(change);
    if (isApiTask(change.taskId)) this.api?.record(change);
  }

  /** One request with an API token (ADR 0055). The token itself says who is asking. */
  async apiRequest(raw: z.input<typeof apiRequest>): Promise<ApiResult> {
    if (this.wipe.blocks()) return { kind: "refused", code: "unavailable" };
    return this.owned(workspaceId.parse(this.name), this.api, "Workspace API").handle(raw);
  }

  claimApiTask(raw: ApiJob) {
    const job = apiJob.parse(raw);
    return this.owned(job.workspaceId, this.api, "Workspace API").claim(job);
  }

  // ---- Published pages (ADR 0057). ----

  publishPage(actor: PageActor, draft: PageDraft) {
    return this.pagesFor(actor.workspaceId).publish(actor, draft);
  }

  readPage(actor: PageActor, id: string | undefined, offset: number) {
    return this.pagesFor(actor.workspaceId).read(actor, id, offset);
  }

  /** `approved` is set only by a thread that runs a member's approval. */
  changePage(actor: PageActor, change: PageChange, approved: boolean) {
    return this.pagesFor(actor.workspaceId).change(actor, change, approved);
  }

  async pagesOverview(raw: PageCaller) {
    const caller = pageCaller.parse(raw);
    const admin = await this.isWorkspaceAdmin(caller.workspaceId, caller.memberId);
    return { admin, ...this.pagesFor(caller.workspaceId).overview(caller, admin) };
  }

  async operatePage(raw: PageCaller, operation: PageOperation) {
    const caller = pageCaller.parse(raw);
    const admin = await this.isWorkspaceAdmin(caller.workspaceId, caller.memberId);
    return this.pagesFor(caller.workspaceId).operate(caller, admin, pageOperation.parse(operation));
  }

  pageTicket(raw: PageCaller, page: string, from: keyof typeof ticketMs) {
    const caller = pageCaller.parse(raw);
    return this.pagesFor(caller.workspaceId).ticket(caller, page, ticketMs[from]);
  }

  /** What a browser sees at a page's link. Nothing while a wipe runs. */
  openPage(slug: string, ticket: string | undefined, latest: boolean) {
    return this.wipe.blocks() ? undefined : this.pages?.open(slug, ticket, latest);
  }

  private pagesFor(workspace: WorkspaceId) {
    if (this.wipe.blocks()) throw new ValidationError("This workspace's data is being deleted");
    if (!this.config.pagesUrl) throw new ConfigError("CARL_PAGES_URL isn't set");
    return this.owned(workspace, this.pages, "Workspace pages");
  }

  /** For the dashboard, which checks that the caller is an active full member. */
  async apiAccess(raw: z.input<typeof apiCaller>, rawChange?: z.input<typeof apiAccessChange>) {
    const { workspaceId: workspace, memberId: member, orgId: org } = apiCaller.parse(raw);
    const change = apiAccessChange.optional().parse(rawChange);
    const api = this.owned(workspace, this.api, "Workspace API");
    const admin = await this.isWorkspaceAdmin(workspace, member);
    const result = change && (await api.change(member, org, admin, change));
    return { admin, result, ...api.overview(member, org, admin) };
  }

  async dashboardActivity(raw: z.input<typeof activityScope>) {
    const { workspaceId, memberId, orgId } = activityScope.parse(raw);
    const schedules = this.schedulesFor(workspaceId);
    const rows = this.activity?.list(memberId, orgId) ?? [];
    const tasks = rows.map(({ taskId }) => taskId);
    const db = this.env.DB;
    const charges =
      orgId && db && tasks.length
        ? await taskCharges(
            db,
            orgId,
            tasks,
            this.spendFor(workspaceId).ledger.reservationIds({ member: memberId, tasks }),
          ).catch((error: unknown) => {
            this.logger.warn("activity.charges_failed", { workspaceId, code: errorCode(error) });
          })
        : undefined;
    return rows.map(({ scheduleId, ...row }) => {
      const schedule =
        row.kind === "schedule" && scheduleId ? schedules.get(scheduleId) : undefined;
      const prompt =
        schedule &&
        schedule.status !== "deleted" &&
        schedule.creator === memberId &&
        schedule.orgId === (orgId ?? null)
          ? shortSchedulePrompt(schedule.prompt)
          : undefined;
      const cost = charges?.get(row.taskId);
      return { ...row, prompt, ...(cost !== undefined && { cost }) };
    });
  }

  recordApprovalAudit(raw: ApprovalAudit) {
    const { workspaceId, orgId, connectionId, detail, ...event } = approvalAudit.parse(raw);
    this.settingsFor(workspaceId);
    const connection = connectionId && this.integrations?.auditConnectionFor(connectionId, orgId);
    this.audit.record(orgId, {
      ...event,
      detail: { ...detail, ...(connection && { connection }) },
    });
  }

  /**
   * One page of the audit log as a CSV export reads it, for an admin of this organization. The
   * first page is recorded in the log itself, after it is read.
   */
  async dashboardAuditExport(
    raw: z.input<typeof auditExportRequest>,
  ): Promise<{ rows: AuditRow[]; next?: AuditCursor | undefined } | undefined> {
    const {
      workspaceId: workspace,
      memberId: member,
      orgId: org,
      ...query
    } = auditExportRequest.parse(raw);
    const { admins, currentOrg } = this.settingsFor(workspace);
    if (!(await admins.isAdmin(member)) || (await currentOrg()) !== org) return;
    const { filter, from, to, before } = query;
    const events = this.audit.page(org, query, auditExportPageSize);
    let spend: AuditRow[] = [];
    if (filter === "all" || filter === "spend") {
      if (!this.env.DB) throw new ConfigError(["DB"]);
      // The log shows 90 days, so the export does too.
      const since = Math.max(Date.now() - auditRetentionMs, from - 1);
      const keys = this.spendFor(workspace).ledger.paidSettlementKeys(since);
      spend = await auditSpend(this.env.DB, org, since, keys, auditExportPageSize, {
        until: to,
        before,
      });
    }
    // Newest first, ties broken by ID the way SQLite compares it, so the next page can resume.
    const rows = [...events, ...spend]
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
      .slice(0, auditExportPageSize);
    if (!before) this.audit.setting(org, member, { kind: "audit_export", filter, from, to });
    const last = rows.length === auditExportPageSize ? rows.at(-1) : undefined;
    return { rows, next: last && { at: last.at, id: last.id } };
  }

  async dashboardAudit(raw: z.input<typeof auditRequest>): Promise<AuditRow[] | undefined> {
    const {
      workspaceId: workspace,
      memberId: member,
      orgId: org,
      filter,
    } = auditRequest.parse(raw);
    const { admins, currentOrg } = this.settingsFor(workspace);
    if (!(await admins.isAdmin(member)) || (await currentOrg()) !== org) return;
    const events = filter === "spend" ? [] : this.audit.list(org, filter);
    if (filter === "approvals" || filter === "settings") return events;
    const since = Date.now() - auditRetentionMs;
    const { ledger } = this.spendFor(workspace);
    const limit = filter === "spend" ? auditRowLimit : 200;
    const db = this.env.DB;
    if (org && !db) throw new ConfigError(["DB"]);
    const spend =
      org && db
        ? await auditSpend(db, org, since, ledger.paidSettlementKeys(since), limit)
        : ledger.auditSpend(since, limit);
    return [...events, ...spend].sort((a, b) => b.at - a.at);
  }

  scheduleDestination(request: ScheduleLookup) {
    const { workspaceId, scheduleId } = scheduleLookup.parse(request);
    const schedule = this.schedulesFor(workspaceId).get(scheduleId);
    if (!schedule || schedule.status === "deleted") return;
    return { channelId: schedule.channelId, threadTs: schedule.threadTs };
  }

  fireSchedule(payload: ScheduleOccurrence, timer?: { id: string }) {
    const id = timer === undefined ? undefined : eventIdentifier.parse(timer.id);
    return this.schedulesFor().fire(scheduleOccurrence.parse(payload), id);
  }

  /** Timers of interval and watch schedules. See `ScheduleServices.arm`. */
  fireCadence(payload: ScheduleOccurrence, timer?: { id: string }) {
    return this.fireSchedule(payload, timer);
  }

  /** Timers of jobs. See `TimerKind`. */
  fireJob(payload: ScheduleOccurrence, timer?: { id: string }) {
    return this.fireSchedule(payload, timer);
  }

  jobStatus(request: ScheduleLookup) {
    const { workspaceId, scheduleId } = scheduleLookup.parse(request);
    return Promise.resolve(this.schedulesFor(workspaceId).jobs.view(scheduleId));
  }

  saveJob(raw: z.input<typeof jobSave>) {
    const request = jobSave.parse(raw);
    return this.schedulesFor(request.workspaceId).saveJob(request);
  }

  waitForJobApproval(raw: z.input<typeof jobWait>) {
    const request = jobWait.parse(raw);
    this.schedulesFor(request.workspaceId).jobs.wait(request);
  }

  endJobWait(raw: z.input<typeof jobWaitEnd>) {
    const request = jobWaitEnd.parse(raw);
    return this.schedulesFor(request.workspaceId).endJobWait(request);
  }

  answerJob(raw: z.input<typeof jobAnswer>) {
    const request = jobAnswer.parse(raw);
    return this.schedulesFor(request.workspaceId).answerJob(request);
  }

  changeJob(raw: z.input<typeof jobChange>) {
    const request = jobChange.parse(raw);
    return this.schedulesFor(request.workspaceId).changeJob(request);
  }

  offerScheduleHandover(raw: z.input<typeof handoverRequest>) {
    const request = handoverRequest.parse(raw);
    return this.schedulesFor(request.workspaceId).offerHandover(request);
  }

  decideScheduleHandover(raw: z.input<typeof handoverDecision>) {
    const request = handoverDecision.parse(raw);
    return this.schedulesFor(request.workspaceId).decideHandover(request);
  }

  startScheduleRun(request: ScheduleRunKey) {
    const parsed = scheduleRunKey.parse(request);
    return this.schedulesFor(parsed.workspaceId).start(parsed);
  }

  recordScheduleAnchor(request: ScheduleAnchor) {
    const parsed = scheduleAnchor.parse(request);
    this.schedulesFor(parsed.workspaceId).recordAnchor(parsed);
  }

  finishScheduleRun(request: z.input<typeof scheduleFinish>) {
    const parsed = scheduleFinish.parse(request);
    return this.schedulesFor(parsed.workspaceId).finish(parsed);
  }

  failScheduleApproval(request: ScheduleApprovalFailure) {
    const parsed = scheduleApprovalFailure.parse(request);
    return this.schedulesFor(parsed.workspaceId).finish(parsed);
  }

  completeScheduleApproval(request: z.input<typeof scheduleApprovalCompletion>) {
    const { workspaceId, scheduleId, occurrence, memberId, orgId, messageTs } =
      scheduleApprovalCompletion.parse(request);
    const schedules = this.schedulesFor(workspaceId);
    this.ctx.storage.transactionSync(() => {
      schedules.unread.completeApproval(scheduleId, occurrence, memberId, orgId ?? null, messageTs);
    });
  }

  /** Adds a test run to its schedule's history. A test run changes no schedule state. */
  recordScheduleTest(report: ScheduleTestReport) {
    const { workspaceId, ...parsed } = scheduleTestReport.parse(report);
    this.schedulesFor(workspaceId).recordHistory(parsed, "test");
  }

  listScheduleRuns(request: ScheduleRunsRequest) {
    const parsed = scheduleRunsRequest.parse(request);
    return Promise.resolve(this.schedulesFor(parsed.workspaceId).history(parsed));
  }

  saveScheduleNotes(request: ScheduleNotes) {
    const parsed = scheduleNotes.parse(request);
    this.schedulesFor(parsed.workspaceId).saveNotes(parsed);
  }

  /** Returns a new secret only on create; the caller sends it to the member privately. */
  changeScheduleWebhook(change: WebhookChange) {
    const parsed = webhookChange.parse(change);
    return this.schedulesFor(parsed.workspaceId).changeWebhook(parsed);
  }

  acceptScheduleWebhook(call: ScheduleWebhookCall) {
    const parsed = scheduleWebhookCall.parse(call);
    return this.schedulesFor(parsed.workspaceId).acceptWebhook(parsed);
  }

  async recordGitHubDelivery(kind: "ping" | "event", receivedAt: number) {
    if (this.config.CARL_MODE === "hosted") return;
    await recordGitHubDelivery(this.ctx.storage, kind, receivedAt);
  }

  acceptScheduleSlackMessage(call: SlackScheduleMessage) {
    const parsed = slackScheduleMessage.parse(call);
    return this.schedulesFor(parsed.workspaceId).acceptSlack(parsed, () =>
      modeServices(this.env, this.config).scheduleSlackInstall(parsed.workspaceId),
    );
  }

  hasActiveSlackSchedule(workspace: WorkspaceId, channelId: string) {
    return this.schedulesFor(workspaceId.parse(workspace)).hasActiveSlackSchedule(
      slackScheduleMessage.shape.channelId.parse(channelId),
    );
  }

  acceptScheduleGitHubEvent(call: ScheduleGitHubCall) {
    const parsed = scheduleGitHubCall.parse(call);
    return this.schedulesFor(parsed.workspaceId).acceptGitHub(parsed);
  }

  hasSelfHostedGitHubSchedule(workspace: WorkspaceId, repo: string) {
    return this.schedulesFor(workspaceId.parse(workspace)).hasSelfHostedGitHubSchedule(
      githubScheduleRepo.parse(repo),
    );
  }

  private schedulesFor(workspace = workspaceId.parse(this.name)) {
    if (workspace !== this.name || !this.schedules) {
      throw new ValidationError("Schedules do not match this workspace");
    }
    return this.schedules;
  }

  recordViewedChannel(workspace: WorkspaceId, member: MemberId, channel?: string) {
    this.viewedFor(workspace).record(member, channel);
  }

  viewedChannel(workspace: WorkspaceId, member: MemberId) {
    return this.viewedFor(workspace).current(member);
  }

  claimSuggestedPrompts(workspace: WorkspaceId, member: MemberId, channel?: string) {
    return this.viewedFor(workspace).claimPrompts(member, channel);
  }

  private viewedFor(workspace: WorkspaceId) {
    return this.owned(workspace, this.viewed, "Viewed channel");
  }

  listChannelMemory(scope: MemoryScope) {
    return this.memoryFor(scope.workspaceId).list(memoryScope.parse(scope));
  }

  changeChannelMemory(scope: MemoryScope, change: MemoryChange, source: MemorySource) {
    return this.memoryFor(scope.workspaceId).change(memoryScope.parse(scope), change, source);
  }

  clearChannelMemory(workspace: WorkspaceId, org: OrgId) {
    this.memoryFor(workspace).clear(orgId.parse(org));
  }

  async startKnowledge(workspace: WorkspaceId) {
    const knowledge = this.knowledgeFor(workspace);
    if (await knowledge.begin()) await this.scheduleKnowledge();
  }

  /** Callers check that `setBy` is an admin. Returns false when channel learning is off. */
  async chooseLearningChannels(change: z.input<typeof learningChannelsChange>) {
    const { workspaceId: workspace, setBy, channels } = learningChannelsChange.parse(change);
    const knowledge = this.knowledgeFor(workspace);
    if (!(await knowledge.choose(channels, setBy))) return false;
    await this.scheduleKnowledge();
    return true;
  }

  learningChannels(workspace: WorkspaceId) {
    return this.knowledgeFor(workspace).chosen();
  }

  browseLearnedFacts(workspace: WorkspaceId, org: OrgId, user: MemberId, query: string) {
    return this.knowledgeFor(workspace).browse(
      orgId.parse(org),
      memberId.parse(user),
      learnedFactSearch.parse(query),
    );
  }

  forgetLearnedFact(workspace: WorkspaceId, org: OrgId, user: MemberId, id: number) {
    return this.knowledgeFor(workspace).forget(
      orgId.parse(org),
      undefined,
      memberId.parse(user),
      learnedFactId.parse(id),
    );
  }

  async observeKnowledge(raw: ChannelObservation) {
    const observation = channelObservation.parse(raw);
    const { event } = observation;
    // Messages from before a wipe must not teach Carl again.
    if (this.wipe.blocks(event.kind === "observed" ? Number(event.message.ts) * 1_000 : undefined))
      return;
    const knowledge = this.knowledgeFor(observation.workspaceId);
    const session = await knowledge.begin();
    if (!session || session.store.current()?.generation !== session.install.generation) return;
    knowledge.observe(session.store, observation, session.install.botUserId);
    await this.scheduleKnowledge();
  }

  private async scheduleKnowledge() {
    const { config } = this;
    const seconds =
      config.CARL_MODE === "hosted" ? 60 : Math.ceil(60 / config.HISTORY_CALLS_PER_MINUTE);
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!this.knowledge?.hasScheduledWork()) return;
      const schedule = await this.scheduleEvery(seconds, "tickKnowledge");
      const previous = await this.ctx.storage.get<string>("knowledge:schedule");
      if (previous && previous !== schedule.id) await this.cancelSchedule(previous);
      if (previous !== schedule.id) await this.ctx.storage.put("knowledge:schedule", schedule.id);
    });
  }

  private async stopIdleKnowledge(knowledge: KnowledgeRuntime) {
    if (knowledge.hasScheduledWork()) return;
    await this.ctx.blockConcurrencyWhile(async () => {
      if (knowledge.hasScheduledWork()) return;
      const id = await this.ctx.storage.get<string>("knowledge:schedule");
      if (!id) return;
      await this.cancelSchedule(id);
      await this.ctx.storage.delete("knowledge:schedule");
    });
  }

  async tickKnowledge() {
    if (this.wipe.blocks()) return;
    const knowledge = this.knowledgeFor(workspaceId.parse(this.name));
    await knowledge.tick();
    await this.stopIdleKnowledge(knowledge);
  }

  async clearKnowledge(
    workspace: WorkspaceId,
    occurredAt: number,
    org?: OrgId,
    removedGeneration?: string,
    reinstalledAt?: number,
  ) {
    // The wipe clears everything, and a late uninstall event must not write to what is left.
    if (this.wipe.blocks(occurredAt)) return;
    const knowledge = this.knowledgeFor(workspace);
    const { config } = this;
    const generation =
      config.CARL_MODE === "selfhost"
        ? await selfHostGeneration(config.SLACK_BOT_TOKEN)
        : z.string().optional().parse(removedGeneration);
    const removedOrg = expectedOrgId.parse(org);
    const reinstall = z.int().positive().optional().parse(reinstalledAt);
    knowledge.clear(removedOrg, z.int().nonnegative().parse(occurredAt), generation);
    this.activity?.clear(removedOrg, reinstall);
    this.audit.clear(removedOrg, reinstall);
    this.skills?.clear(removedOrg, reinstall);
    this.api?.clear(removedOrg, reinstall);
    this.pages?.clear(removedOrg, reinstall);
    this.schedulesFor(workspace).unread.clear(removedOrg ?? null, reinstall);
    await this.stopIdleKnowledge(knowledge);
    // The rest of a hosted workspace's data follows, unless Carl is already back (ADR 0060).
    if (removedOrg && reinstall === undefined)
      await this.wipe.uninstalled(removedOrg, this.wipeFor(workspace));
  }

  recallKnowledge(scope: MemoryScope, request: string, user?: string, internalChannel?: boolean) {
    const { workspaceId, orgId, channelId } = memoryScope.parse(scope);
    return this.knowledgeFor(workspaceId).recall(
      orgId,
      channelId,
      z.string().parse(request),
      memberId.optional().parse(user),
      z.boolean().optional().parse(internalChannel),
    );
  }

  async knowledgeCommand(
    scope: MemoryScope,
    user: string,
    raw: z.input<typeof knowledgeCommandInput>,
  ) {
    const { workspaceId, orgId, channelId } = memoryScope.parse(scope);
    const knowledge = this.knowledgeFor(workspaceId);
    const member = memberId.parse(user);
    const command = knowledgeCommandInput.parse(raw);
    if (command.kind === "list")
      return { kind: command.kind, facts: await knowledge.list(orgId, channelId, member) } as const;
    if (command.kind === "forget")
      return {
        kind: command.kind,
        forgotten: await knowledge.forget(orgId, channelId, member, command.id),
      } as const;
    knowledge.mute(orgId, channelId, member, command.muted);
    return { kind: "mute" } as const;
  }

  private knowledgeFor(workspace: WorkspaceId) {
    if (workspaceId.parse(workspace) !== this.name || !this.knowledge) {
      throw new ValidationError("Workspace knowledge does not match this agent");
    }
    return this.knowledge;
  }

  private memoryFor(workspace: WorkspaceId) {
    return this.owned(workspace, this.memory, "Workspace memory");
  }

  private owned<Store>(workspace: WorkspaceId, store: Store | undefined, label: string): Store {
    if (workspaceId.parse(workspace) !== this.name || !store) {
      throw new ValidationError(`${label} does not match this agent`);
    }
    return store;
  }

  async reserve(
    request: SpendRequest,
    expectedOrg?: OrgId,
    id?: ReservationId,
    ownKey?: boolean,
  ): Promise<ReserveResult> {
    const { billing, logger } = this.ready();
    const spend = spendRequest.parse(request);
    if (spend.workspaceId !== this.name) {
      throw new ValidationError("Workspace does not match billing account");
    }
    try {
      const reservation = await billing.reserve(
        spend,
        expectedOrgId.parse(expectedOrg),
        reservationId.optional().parse(id),
        z.boolean().optional().parse(ownKey),
      );
      logger.info("billing.reserved", {
        reservationId: reservation.id,
        taskId: spend.taskId,
        maxMicroUsd: reservation.request.maxCost,
      });
      // Checked with this hold in the ledger, so steps that run at once can't pass the cap together.
      const cap = this.schedules?.jobs.overCap(spend.taskId);
      if (cap !== undefined) {
        await this.release(reservation.id, expectedOrg);
        return { kind: "job_limit", cap };
      }
      return { kind: "reserved", reservation };
    } catch (error) {
      if (error instanceof SpendLimitError) {
        if (error.scope === "workspace") this.checkSpendAlerts(true);
        return { kind: "spend_limit", scope: error.scope };
      }
      if (error instanceof InsufficientFundsError) {
        this.checkSpendAlerts(true);
        return { kind: "insufficient_funds" };
      }
      if (error instanceof PlanInactiveError) return { kind: "plan_inactive" };
      if (error instanceof SandboxLimitError) return { kind: "sandbox_limit", limit: error.limit };
      if (error instanceof ToolLimitError) return { kind: "tool_limit", limit: error.limit };
      if (error instanceof NotInstalledError) return { kind: "not_installed" };
      throw error;
    }
  }

  /**
   * The check a task passes before it starts: a working plan and, on the workspace's own key, a
   * saved key. Refusing here keeps the reason private and starts no work.
   */
  async admit(workspace: WorkspaceId): Promise<TaskAdmission> {
    const { home } = this.settingsFor(workspace);
    const admission = await this.ready().billing.admit();
    if (admission.kind !== "ok") return admission;
    if (admission.graceEnds !== undefined) {
      // One note a week to the admins, off the task's path.
      const text = graceNudge(admission.graceEnds, this.planUrl);
      this.ctx.waitUntil(
        this.owned(workspace, this.spending, "Workspace spend").notices.planNudge(Date.now(), text),
      );
    }
    return admission.ownKey && !home.hasStoredKey() ? { kind: "no_key" } : { kind: "ok" };
  }

  /** Hosted only: what a finished task cost, for the receipt sent to the member who asked. */
  taskReceipt(request: z.input<typeof receiptRequest>) {
    const { workspaceId: workspace, taskId: task } = receiptRequest.parse(request);
    this.settingsFor(workspace);
    return this.ready().billing.receipt(task);
  }

  async settle(
    id: ReservationId,
    actual: MicroUsd,
    backgroundOrg?: OrgId,
    tokens?: TokenCount,
  ): Promise<void> {
    const reservation = reservationId.parse(id);
    const account = await this.billingAccount(reservation, backgroundOrg);
    await this.settleReservation(reservation, microUsd(actual), account, tokenCount.parse(tokens));
  }

  async deferStoppedCharge(input: DeferredStoppedCharge): Promise<void> {
    const charge = deferredStoppedCharge.parse(input);
    // The schedule itself keeps the pending charge across restarts.
    await this.scheduleEvery(stoppedRetrySeconds, "finishStoppedCharge", {
      ...charge,
      deadline: Date.now() + stoppedDeadlineMs,
    });
  }

  async finishStoppedCharge(_payload: unknown, timer: { id: string }): Promise<void> {
    const timerId = eventIdentifier.parse(timer.id);
    const scheduled = await this.getScheduleById(timerId);
    if (scheduled?.callback !== "finishStoppedCharge") return;
    const {
      reservationId: id,
      spec,
      reference,
      fallback,
      deadline,
    } = stoppedTimer.parse(scheduled.payload);
    const { billing, logger, lookupStoppedUsage } = this.ready();
    const account = await billing.accountForReservation(id);
    const rows = await account?.ledger.entries(account.account, { reservationId: id });
    const held = rows?.some((row) => row.kind === "reserve" && row.spendKind === "model");
    const closed = rows?.some((row) => row.kind === "settle" || row.kind === "release");
    if (!account || !held || closed) {
      if (closed) await billing.forget(id);
      await this.cancelSchedule(timerId);
      return;
    }

    const reported = await lookupStoppedUsage(reference);
    let actual;
    if (reported) {
      try {
        actual = quoteModelCost(spec, { usage: reported.usage });
        logger.info("billing.stop_reconciled", {
          providerCostUsd: reported.providerCostUsd,
          carlQuoteMicroUsd: actual,
        });
      } catch {
        logger.warn("model.usage_unpriced", { reservationId: id });
      }
    }
    if (actual === undefined) {
      if (Date.now() < deadline) return;
      logger.warn("billing.stop_estimated", { reservationId: id, deadline });
      actual = fallback;
    }
    await this.settleReservation(id, actual, account);
    await this.cancelSchedule(timerId);
  }

  private async settleReservation(
    reservation: ReservationId,
    actual: MicroUsd,
    { gate, ledger, account }: BillingAccount,
    tokens?: TokenCount,
  ): Promise<void> {
    const { billing, logger } = this.ready();
    await gate.settle(reservation, actual, tokens);
    await billing.forget(reservation);
    this.checkSpendAlerts(false);
    const rows = await ledger.entries(account, { reservationId: reservation });
    const held = rows.find(({ kind }) => kind === "reserve");
    const settled = rows.find(({ kind }) => kind === "settle");
    if (held?.kind !== "reserve" || settled?.kind !== "settle") return;
    logger.info("billing.settled", {
      reservationId: reservation,
      taskId: held.taskId,
      actualMicroUsd: settled.amount,
      releasedMicroUsd: held.amount - settled.amount,
    });
  }

  /** Counts open browsers per workspace. A claim that nobody released ends by itself. */
  async claimBrowser(id: ReservationId, expiresAt: number): Promise<boolean> {
    const claim = { id: reservationId.parse(id), expiresAt: z.int().parse(expiresAt) };
    return this.ctx.storage.transaction(async (storage) => {
      const open = await openBrowsers(storage);
      if (open.length >= browserLimits.perWorkspace) return false;
      await storage.put(browserClaimsKey, [...open, claim]);
      return true;
    });
  }

  async releaseBrowser(id: ReservationId): Promise<void> {
    const claim = reservationId.parse(id);
    await this.ctx.storage.transaction(async (storage) => {
      const open = await openBrowsers(storage);
      await storage.put(
        browserClaimsKey,
        open.filter((other) => other.id !== claim),
      );
    });
  }

  async release(id: ReservationId, backgroundOrg?: OrgId): Promise<void> {
    const { billing, logger } = this.ready();
    const reservation = reservationId.parse(id);
    const { gate } = await this.billingAccount(reservation, backgroundOrg);
    await gate.release(reservation);
    await billing.forget(reservation);
    logger.info("billing.released", { reservationId: reservation });
  }

  /** Alerts run after the task's billing step and never fail it. */
  private checkSpendAlerts(refused: boolean) {
    this.ctx.waitUntil(this.spendFor().notices.checkThresholds(Date.now(), refused));
  }

  weeklyUsageReport() {
    return this.spendFor().notices.weeklyReport(Date.now());
  }

  /** Plain data for the `usage` command and App Home. Workspace data is for admins only. */
  async usageSummary(request: z.input<typeof usageRequest>) {
    const {
      workspaceId: workspace,
      memberId: member,
      includeWorkspace,
    } = usageRequest.parse(request);
    const { ledger, limits } = this.spendFor(workspace);
    const now = Date.now();
    const summary = usageSummary(
      await ledger.entries(workspace, monthlyPeriod(now)),
      now,
      member,
      (id) => limits.memberLimit(id),
    );
    if (!includeWorkspace) return { member: summary.member, workspace: undefined };
    return {
      member: summary.member,
      workspace: {
        month: summary.month,
        nearLimit: summary.nearLimit,
        budget: await this.ready().billing.budget(now),
        defaultLimit: { setting: limits.defaultSetting(), effective: limits.defaultLimit() },
        overrides: limits.overrides(),
      },
    };
  }

  setMemberLimit(change: z.input<typeof memberLimitChange>) {
    const {
      workspaceId: workspace,
      memberId: member,
      limit,
      setBy,
    } = memberLimitChange.parse(change);
    const { limits } = this.spendFor(workspace);
    return this.changeSpendLimit(
      workspace,
      setBy,
      { kind: "member_limit", memberId: member, limit },
      (now) => {
        limits.setMember(member, limit, setBy, now);
      },
    );
  }

  setDefaultMemberLimit(change: z.input<typeof defaultLimitChange>) {
    const { workspaceId: workspace, setting, setBy } = defaultLimitChange.parse(change);
    const { limits } = this.spendFor(workspace);
    return this.changeSpendLimit(workspace, setBy, { kind: "default_limit", setting }, (now) => {
      limits.setDefault(setting, setBy, now);
    });
  }

  private async changeSpendLimit(
    workspace: WorkspaceId,
    setBy: MemberId,
    detail: AuditSetting,
    save: (now: number) => void,
  ) {
    const org = await this.settingsFor(workspace).currentOrg();
    save(Date.now());
    this.audit.setting(org, setBy, detail);
  }

  /** Everything App Home shows this member; admin-only data only for admins. */
  async homeState(request: z.input<typeof homeRequest>) {
    const { workspaceId: workspace, memberId: member } = homeRequest.parse(request);
    const { home, admins } = this.settingsFor(workspace);
    const isAdmin = await admins.isAdmin(member);
    const spend = await this.usageSummary({
      workspaceId: workspace,
      memberId: member,
      includeWorkspace: isAdmin,
    });
    const org = await this.settingsFor(workspace).currentOrg();
    const state = {
      ...(await home.state(member, isAdmin, spend)),
      // Hosted admins edit the brand kit on the web dashboard.
      ...(isAdmin &&
        this.config.CARL_MODE === "selfhost" && { brand: brandHome(this.brandKit(workspace)) }),
      schedules: homeSchedules(this.schedulesFor(workspace), workspace, org, member),
    };
    const autoTopUp = isAdmin ? await this.autoTopUp?.home(Date.now()) : undefined;
    const withTopUp = autoTopUp ? { ...state, autoTopUp } : state;
    // Receipts are hosted only, and each member sees their own.
    return state.aiMode
      ? {
          ...withTopUp,
          receipts: await this.ready().billing.receipts(member, MAX_HOME_RECEIPTS),
        }
      : withTopUp;
  }

  /** Hosted only: the auto top-up settings an admin edits in App Home. */
  autoTopUpHome(request: z.input<typeof homeRequest>) {
    this.settingsFor(homeRequest.parse(request).workspaceId);
    return this.autoTopUp?.home(Date.now());
  }

  async saveAutoTopUp(change: z.input<typeof autoTopUpChange>) {
    const parsed = autoTopUpChange.parse(change);
    this.settingsFor(parsed.workspaceId);
    if (!this.autoTopUp) return { kind: "not_installed" } as const;
    return this.autoTopUp.save(parsed, Date.now());
  }

  isWorkspaceAdmin(workspace: WorkspaceId, member: MemberId) {
    return this.settingsFor(workspace).admins.isAdmin(memberId.parse(member));
  }

  selfHostWelcome(workspace: WorkspaceId, operation: WelcomeOperation) {
    if (this.config.CARL_MODE !== "selfhost") return false;
    this.settingsFor(workspace);
    return updateWelcome(this.ctx.storage, operation);
  }

  /** Thread wiring only. The only path that returns stored model keys. */
  threadModel(workspace: WorkspaceId) {
    return this.settingsFor(workspace).home.threadModel();
  }

  checkSetupModelKey(workspace: WorkspaceId, configured: ModelProvider) {
    return this.settingsFor(workspace).home.checkStoredModelKey(configured);
  }

  async recordSetupSlackEvent(receivedAt: number) {
    if (this.config.CARL_MODE !== "selfhost") return;
    await this.ctx.storage.transaction(async (transaction) => {
      const previous = await transaction.get<number>(setupSlackEventTimeKey);
      if (previous !== undefined && previous > receivedAt - setupEventIntervalMs) return;
      await transaction.put({ [setupSlackEventKey]: true, [setupSlackEventTimeKey]: receivedAt });
    });
  }

  async readSetupSlackEvent() {
    const values = await this.ctx.storage.get<number | boolean>([
      setupSlackEventKey,
      setupSlackEventTimeKey,
    ]);
    const receivedAt = values.get(setupSlackEventTimeKey);
    if (typeof receivedAt === "number") return receivedAt;
    return values.get(setupSlackEventKey) === true ? "received" : "none";
  }

  setDefaultModel(change: z.input<typeof modelChange>) {
    const parsed = modelChange.parse(change);
    return this.settingsFor(parsed.workspaceId).home.setModel(parsed);
  }

  /** Thread wiring and the settings pages. Callers that show it check for an admin first. */
  brandKit(workspace: WorkspaceId) {
    return this.settingsFor(workspaceId.parse(workspace)).brand.get();
  }

  /** Saves the brand kit for an admin (ADR 0061). */
  async setBrandKit(raw: z.input<typeof brandChange>): Promise<BrandSave> {
    const change = brandChange.parse(raw);
    const settings = this.settingsFor(change.workspaceId);
    if (!(await settings.admins.isAdmin(change.setBy))) return { kind: "forbidden" };
    const org = await settings.currentOrg();
    const result = settings.brand.save(change, Date.now());
    if (result.kind === "saved")
      this.audit.setting(org, change.setBy, { kind: "brand_kit", cleared: result.cleared });
    return result;
  }

  workspaceInstructions(workspace: WorkspaceId) {
    return this.settingsFor(workspace).home.instructions();
  }

  setWorkspaceInstructions(change: z.input<typeof instructionsChange>) {
    const parsed = instructionsChange.parse(change);
    return this.settingsFor(parsed.workspaceId).home.setInstructions(parsed);
  }

  /** Hosted only: switches between Carl's credits and the workspace's own key. */
  setAiMode(change: z.input<typeof aiModeChange>) {
    const parsed = aiModeChange.parse(change);
    return this.settingsFor(parsed.workspaceId).home.setAiMode(parsed);
  }

  /** Hosted only: `credits` or `own`, so a key saved on Carl's AI can offer the switch. */
  aiMode(workspace: WorkspaceId) {
    return this.settingsFor(workspaceId.parse(workspace)).home.aiMode();
  }

  /** Returns only whether the key was saved. */
  saveModelKey(change: z.input<typeof modelKeyChange>) {
    const parsed = modelKeyChange.parse(change);
    return this.settingsFor(parsed.workspaceId).home.saveKey(parsed);
  }

  /** Returns only whether a saved key was removed. */
  removeModelKey(removal: z.input<typeof modelKeyRemoval>) {
    const parsed = modelKeyRemoval.parse(removal);
    return this.settingsFor(parsed.workspaceId).home.removeKey(parsed);
  }

  deleteMemoryFact(deletion: z.input<typeof memoryDeletion>) {
    const parsed = memoryDeletion.parse(deletion);
    return this.settingsFor(parsed.workspaceId).home.deleteFact(parsed);
  }

  /** Names and descriptions of the skills one member's task can use. */
  skillCatalog(raw: SkillActor) {
    const actor = skillActor.parse(raw);
    return this.skillsFor(actor.workspaceId).catalog(actor);
  }

  loadSkill(raw: SkillActor, target: z.input<typeof savedSkill>, file?: string) {
    const actor = skillActor.parse(raw);
    const skills = this.skillsFor(actor.workspaceId);
    return skills.load(actor, savedSkill.parse(target), z.string().optional().parse(file));
  }

  skillsOverview(raw: SkillActor) {
    const actor = skillActor.parse(raw);
    return this.skillsFor(actor.workspaceId).overview(actor);
  }

  viewSkill(raw: SkillActor, target: z.input<typeof skillTarget>) {
    const actor = skillActor.parse(raw);
    return this.skillsFor(actor.workspaceId).view(actor, skillTarget.parse(target));
  }

  changeSkill(raw: SkillActor, change: SkillChange) {
    const actor = skillActor.parse(raw);
    return this.skillsFor(actor.workspaceId).change(actor, skillChange.parse(change));
  }

  private skillsFor(workspace: WorkspaceId) {
    return this.owned(workspace, this.skills, "Workspace skills");
  }

  private settingsFor(workspace: WorkspaceId) {
    return this.owned(workspace, this.settings, "Workspace settings");
  }

  private spendFor(workspace = workspaceId.parse(this.name)) {
    return this.owned(workspace, this.spending, "Workspace spend");
  }

  private async billingAccount(id: ReservationId, backgroundOrg?: OrgId) {
    const account = await this.ready().billing.accountForReservation(
      id,
      expectedOrgId.parse(backgroundOrg),
    );
    if (!account) throw new ReservationError("Reservation was not found");
    return account;
  }

  private ready() {
    if (!this.services) throw new ValidationError("Workspace agent is not initialized");
    return this.services;
  }
}
