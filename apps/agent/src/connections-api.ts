import type { BrandKit } from "@carl/core";
import { base64 } from "./workspace-brand.js";
import {
  NotInstalledError,
  auditExport,
  auditFilter,
  connectionId,
  memberId,
  orgId,
  pageSlug,
  workspaceId,
} from "@carl/core";
import {
  SlackChannels,
  channelNames,
  instructionsPreview,
  memberNames,
  memoryPreview,
} from "@carl/slack";
import type { SlackNames } from "@carl/slack";
import { getAgentByName } from "agents";
import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";
import { changeSettings, settingsChange } from "./dashboard-settings.js";
import { createTask, newTask, taskDefaults } from "./dashboard-tasks.js";
import { learnedFactId, learnedFactSearch } from "./knowledge-runtime.js";
import { webCommandRequest } from "./mcp/workspace.js";
import type { WebCommandResult, WebConnections } from "./mcp/workspace.js";
import { modelRoleLookupError } from "./model-policy.js";
import { pageOperation } from "./pages/store.js";
import { apiAccessChange, apiLimits } from "./public-api/contracts.js";
import { scheduleChange } from "./schedule-records.js";
import { skillChange, skillTarget } from "./workspace-skills.js";
import { agentConfig, agentLogger } from "./wiring/config.js";
import { modeServices } from "./wiring/mode.js";
import { slackPlatform } from "./wiring/slack.js";

const caller = z.object({ workspaceId, memberId, orgId });
const command = caller.extend({ action: webCommandRequest.shape.action });
const detail = caller.extend({ id: connectionId });
const change = caller.extend({ action: settingsChange });
const schedule = caller.extend({ action: scheduleChange.pick({ scheduleId: true, action: true }) });
const create = caller.extend({ task: newTask });
const directory = caller.extend({ kind: z.enum(["channels", "members"]) });
const learned = caller.extend({ query: learnedFactSearch });
const forget = caller.extend({ id: learnedFactId });
const skill = caller.extend({ target: skillTarget });
const changedSkill = caller.extend({ change: skillChange });
const changedApi = caller.extend({ change: apiAccessChange });
const changedPages = caller.extend({ change: pageOperation });
const openedPage = z.object({ workspaceId, memberId, page: pageSlug });
const audit = caller.extend({ filter: auditFilter });
const exportAudit = caller.extend({ query: auditExport });
const changedWipe = caller.extend({
  action: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("delete"), name: z.string().max(200) }),
    z.object({ kind: z.literal("cancel") }),
  ]),
});
type Caller = z.input<typeof caller>;

/** Opening, saving and reloading a page in the same minute asks Slack for the names once. */
const namesCache = new Map<string, { until: number; names: Promise<SlackNames> }>();
function cachedNames(key: string, load: () => Promise<SlackNames>) {
  const now = Date.now();
  for (const [old, { until }] of namesCache) if (until <= now) namesCache.delete(old);
  const cached = namesCache.get(key);
  if (cached) return cached.names;
  const names = load();
  namesCache.set(key, { until: now + 60_000, names });
  names.catch(() => namesCache.delete(key));
  return names;
}

const notInstalled: WebConnections = { role: "ineligible", connections: [], notSetUp: [] };
const ineligible = { role: "ineligible" } as const;
const askAdmin = "Ask a Slack workspace admin to change this setting.";
const membersOnly = "Sign in with a full member account for this Slack workspace.";
export const scheduleResult = {
  missing: "Schedule not found.",
  forbidden: "Only the creator or a Slack workspace admin can change this schedule.",
  paused: "Schedule paused. Resume it before running it.",
  queued: "Run queued.",
  pending: "Run saved. Carl will retry sending it to the queue.",
  "already queued": "A run is already queued for this minute.",
  busy: "A run is already in progress.",
  unchecked: "This watch hasn't read its address yet. Try again after its next check.",
  "slack only": "This task runs when a Slack message matches its keyword.",
  "github only": "This task runs when it receives a matching GitHub event.",
  active: "Schedule resumed.",
  done: "This schedule has no future runs.",
  expired: "This schedule's end date has passed.",
  ended: "This schedule has no remaining runs through its end date.",
  deleted: "Schedule deleted.",
};

/** The brand kit as the settings page shows it: the logo as an image address. */
function brandPage(kit: BrandKit | undefined) {
  const logo = kit?.logo;
  return {
    colors: kit?.colors.join(", ") ?? "",
    font: kit?.font ?? "",
    tone: kit?.tone ?? "",
    logo: logo && `data:image/${logo.type};base64,${base64(logo.bytes)}`,
  };
}

const apiResult = {
  created: "Token created. Copy it now: Carl won't show it again.",
  revoked: "Token revoked. It stopped working.",
  missing: "That token is no longer available.",
  full: `You can have ${String(apiLimits.tokensPerMember)} tokens. Revoke one first.`,
  off: "API access is off for this workspace. An admin can turn it on.",
  forbidden: askAdmin,
  saved: "API access saved.",
};

const pageResult = {
  missing: "That page is no longer available.",
  forbidden: askAdmin,
  saved: "Saved.",
  deleted: "Page deleted. Its link stopped working.",
};

const wipeNotices = {
  requested: "Deletion requested. It starts in 24 hours, and any admin can cancel it until then.",
  forbidden: "Only a Slack workspace admin or owner can delete workspace data.",
  wrong_name: "That is not the workspace name, so nothing changed.",
  plan_renews: "Cancel the plan on the Billing page first. Nothing changed.",
  already_requested: "A deletion is already requested.",
  cancelled: "Cancelled. Carl keeps this workspace's data.",
  nothing_to_cancel: "No deletion is waiting.",
  already_started: "The deletion has already started and can't be stopped.",
};

/** Hosted dashboard RPC over the existing CARL_AGENT service binding. */
export class ConnectionsApi extends WorkerEntrypoint<Env> {
  async #workspace(raw: Caller) {
    const { workspaceId: workspace, memberId: member, orgId: org } = caller.parse(raw);
    const config = agentConfig(this.env);
    if (config.CARL_MODE !== "hosted") return undefined;
    try {
      const installed = await modeServices(this.env, config).credentials(workspace);
      if (installed.orgId !== org) return undefined;
      const logger = agentLogger(config.LOG_LEVEL);
      const slack = slackPlatform(this.env, config, logger);
      const stub = await getAgentByName(this.env.WORKSPACE_AGENT, workspace);
      // A member an admin left out gets nothing from the dashboard either (ADR 0058).
      if (!(await stub.mayUseCarl(workspace, member))) return undefined;
      return {
        stub,
        workspace,
        actor: { memberId: member, orgId: org },
        config,
        installed,
        logger,
        slack,
      };
    } catch (error) {
      if (error instanceof NotInstalledError) return undefined;
      throw error;
    }
  }

  async #member(raw: Caller) {
    const found = await this.#workspace(raw);
    if (!found) return undefined;
    const role = await found.slack.memberRole(found.workspace, found.actor.memberId);
    if (role === "ineligible" || role === "lookup_failed") return undefined;
    return { ...found, role, isSlackAdmin: role === "admin" };
  }

  async list(raw: Caller): Promise<WebConnections> {
    const found = await this.#workspace(raw);
    return found ? found.stub.mcpWebConnections(found.actor) : notInstalled;
  }

  async detail(raw: z.input<typeof detail>) {
    const input = detail.parse(raw);
    const found = await this.#workspace(input);
    return (await found?.stub.mcpWebDetail(found.actor, input.id)) ?? ineligible;
  }

  async run(raw: z.input<typeof command>): Promise<WebCommandResult> {
    const input = command.safeParse(raw);
    if (!input.success) return { kind: "message", text: "That connection change is unavailable." };
    const found = await this.#workspace(input.data);
    if (!found) return { kind: "message", text: "Carl isn't installed in that Slack workspace." };
    return found.stub.mcpWebCommand({ actor: found.actor, action: input.data.action });
  }

  async settings(raw: Caller) {
    const input = caller.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const state = await found.stub.homeState(input);
    // App Home's rule: Slack admins and owners, and whoever installed Carl.
    const { isAdmin } = state;
    const { model, aiMode, instructions, spend, memory, receipts } = state;
    const learning = found.config.CARL_CHANNEL_LEARNING && found.installed.learningAllowed;
    return {
      role: isAdmin ? ("admin" as const) : ("member" as const),
      model: isAdmin ? model : { current: model.current, source: model.source },
      aiMode: !isAdmin && aiMode ? { mode: aiMode.mode } : aiMode,
      alwaysAllowShown: isAdmin
        ? await found.stub.dashboardAlwaysAllow(input.workspaceId, input.memberId)
        : undefined,
      instructions: isAdmin ? instructions : instructionsPreview(instructions),
      chosenMembers: state.whoMayUse?.chosen,
      ...(isAdmin && { brand: brandPage(await found.stub.brandKit(input.workspaceId)) }),
      spend: isAdmin ? spend : { member: spend.member },
      memory: isAdmin
        ? memory
        : {
            ...memory,
            facts: memory.facts.map((fact) => ({ ...fact, text: memoryPreview(fact.text) })),
          },
      receipts,
      ...(isAdmin && {
        modelKeys: state.modelKeys,
        ...(learning && { learningChannels: await found.stub.learningChannels(input.workspaceId) }),
      }),
    };
  }

  /** Names for the IDs on the settings pages. Only admins set member limits, so only they get members. */
  async directory(raw: z.input<typeof directory>) {
    const { kind, ...input } = directory.parse(raw);
    const found = await this.#member(input);
    if (!found) return undefined;
    const { workspace, actor, stub } = found;
    if (kind === "members" && !(await stub.isWorkspaceAdmin(workspace, actor.memberId)))
      return undefined;
    const { token } = found.installed;
    return cachedNames(`${workspace}:${kind}`, () =>
      kind === "channels" ? channelNames(token) : memberNames(token, workspace),
    );
  }

  async changeSettings(raw: z.input<typeof change>) {
    const input = change.safeParse(raw);
    if (!input.success) return { notice: "Check the value and try again." };
    const { workspaceId, memberId, action } = input.data;
    const found = await this.#member(input.data);
    if (!found) return { notice: membersOnly };
    if (!(await found.stub.isWorkspaceAdmin(workspaceId, memberId))) return { notice: askAdmin };
    if (
      action.kind === "learning" &&
      found.config.CARL_CHANNEL_LEARNING &&
      found.installed.learningAllowed
    ) {
      const slack = new SlackChannels(found.installed.token);
      // A saved channel may have been archived since. Carl skips those, so it can stay.
      const saved = new Set(await found.stub.learningChannels(workspaceId));
      const added = action.channels.filter((id) => !saved.has(id));
      const channels = await Promise.allSettled(added.map((id) => slack.info(id)));
      if (
        channels.some(
          (result) => result.status !== "fulfilled" || !result.value || result.value.is_ext_shared,
        )
      ) {
        return { notice: "Choose public channels that aren't shared with another company." };
      }
    }
    const result = await changeSettings(found.stub, workspaceId, memberId, action, found.logger);
    return typeof result === "string" ? { notice: result } : result;
  }

  async learnedFacts(raw: z.input<typeof learned>) {
    const input = learned.parse(raw);
    const found = await this.#member(input);
    if (!found?.config.CARL_CHANNEL_LEARNING || !found.installed.learningAllowed) return undefined;
    return found.stub.browseLearnedFacts(found.workspace, input.orgId, input.memberId, input.query);
  }

  async forgetLearnedFact(raw: z.input<typeof forget>) {
    const input = forget.safeParse(raw);
    if (!input.success) return { notice: "Choose a fact to forget." };
    const found = await this.#member(input.data);
    if (!found) return { notice: membersOnly };
    if (!found.config.CARL_CHANNEL_LEARNING || !found.installed.learningAllowed)
      return { notice: "Channel learning is off for this workspace." };
    const { orgId: org, memberId: member, id } = input.data;
    const forgotten = await found.stub.forgetLearnedFact(found.workspace, org, member, id);
    return { notice: forgotten ? "Fact forgotten." : "That fact is no longer available." };
  }

  async skills(raw: Caller) {
    const input = caller.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const { admin, ...skills } = await found.stub.skillsOverview(input);
    return { role: admin ? ("admin" as const) : ("member" as const), ...skills };
  }

  /** One skill's text. The workspace answers only for skills this member may see. */
  async skill(raw: z.input<typeof skill>) {
    const input = skill.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const { workspace, actor, stub } = found;
    const [text, admin] = await Promise.all([
      stub.viewSkill(input, input.target),
      stub.isWorkspaceAdmin(workspace, actor.memberId),
    ]);
    return { role: admin ? ("admin" as const) : ("member" as const), skill: text };
  }

  async changeSkill(raw: z.input<typeof changedSkill>) {
    const input = changedSkill.safeParse(raw);
    if (!input.success) return { notice: "Check the skill and try again." };
    const found = await this.#member(input.data);
    if (!found) return { notice: membersOnly };
    const { text } = await found.stub.changeSkill(input.data, input.data.change);
    return { notice: text };
  }

  async apiTokens(raw: Caller) {
    const input = caller.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const { admin, enabled, tokens } = await found.stub.apiAccess(input);
    return { role: admin ? ("admin" as const) : ("member" as const), enabled, tokens };
  }

  async changeApiTokens(raw: z.input<typeof changedApi>) {
    const input = changedApi.safeParse(raw);
    if (!input.success) return { notice: "Check the token's name and try again." };
    const found = await this.#member(input.data);
    if (!found) return { notice: membersOnly };
    const { result } = await found.stub.apiAccess(input.data, input.data.change);
    if (!result) return { notice: membersOnly };
    return {
      notice: apiResult[result.kind],
      ...(result.kind === "created" && { token: result.token }),
    };
  }

  /** Published pages (ADR 0057). `overview` is missing where the deployment has no address for them. */
  async pages(raw: Caller) {
    const input = caller.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const role = found.role === "admin" ? ("admin" as const) : ("member" as const);
    if (!found.config.pagesUrl) return { role };
    const { admin, ...overview } = await found.stub.pagesOverview(input);
    return { role: admin ? ("admin" as const) : ("member" as const), overview };
  }

  async changePages(raw: z.input<typeof changedPages>) {
    const input = changedPages.safeParse(raw);
    if (!input.success) return { notice: "Choose a page and try again." };
    const found = await this.#member(input.data);
    if (!found?.config.pagesUrl) return { notice: membersOnly };
    return { notice: pageResult[await found.stub.operatePage(input.data, input.data.change)] };
  }

  /**
   * A short-lived link to a page for a member who signed in with Slack. Members of a workspace
   * other than the one who installed Carl have no organization of their own here, so the workspace
   * checks the member itself, and the web Worker that they signed in to this workspace.
   */
  async openPage(raw: z.input<typeof openedPage>) {
    const { workspaceId: workspace, memberId: member, page } = openedPage.parse(raw);
    const config = agentConfig(this.env);
    if (config.CARL_MODE !== "hosted" || !config.pagesUrl) return undefined;
    try {
      const { orgId: org } = await modeServices(this.env, config).credentials(workspace);
      const stub = await getAgentByName(this.env.WORKSPACE_AGENT, workspace);
      const caller = { workspaceId: workspace, memberId: member, orgId: org };
      return await stub.pageTicket(caller, page, "dashboard");
    } catch (error) {
      if (error instanceof NotInstalledError) return undefined;
      throw error;
    }
  }

  async schedules(raw: Caller) {
    const input = caller.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    return {
      role: found.role,
      schedules: await found.stub.dashboardSchedules({ ...input, isAdmin: found.isSlackAdmin }),
    };
  }

  async activity(raw: Caller) {
    const input = caller.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const [rows, canAudit] = await Promise.all([
      found.stub.dashboardActivity(input),
      found.stub.isWorkspaceAdmin(input.workspaceId, input.memberId),
    ]);
    return { role: found.role, rows, canAudit };
  }

  async audit(raw: z.input<typeof audit>) {
    const input = audit.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const rows = await found.stub.dashboardAudit(input);
    return rows ? { role: "admin" as const, rows } : { role: "member" as const };
  }

  /** One page of the audit log for a CSV export. The workspace checks the caller is an admin. */
  async auditExport(raw: z.input<typeof exportAudit>) {
    const input = exportAudit.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const page = await found.stub.dashboardAuditExport({ ...input.query, ...input });
    return page ? { role: "admin" as const, ...page } : { role: "member" as const };
  }

  /** What "delete workspace data" would do, for the workspace's admins. */
  async wipePreview(raw: Caller) {
    const input = caller.parse(raw);
    const found = await this.#member(input);
    if (!found) return ineligible;
    const preview = await found.stub.wipePreview(input.workspaceId, input.memberId);
    return preview ? { role: "admin" as const, preview } : { role: "member" as const };
  }

  /** Asks for or cancels a workspace wipe. The workspace checks the caller is an admin. */
  async changeWipe(raw: z.input<typeof changedWipe>) {
    const input = changedWipe.safeParse(raw);
    if (!input.success) return { notice: "Type the workspace name to confirm." };
    const found = await this.#member(input.data);
    if (!found) return { notice: membersOnly };
    const { workspaceId, memberId, action } = input.data;
    const result =
      action.kind === "cancel"
        ? await found.stub.cancelWipe(workspaceId, memberId)
        : await found.stub.requestWipe(workspaceId, memberId, action.name);
    return { notice: wipeNotices[result] };
  }

  /** What the new-task form needs before the member fills it in. */
  async taskDefaults(raw: Caller) {
    const found = await this.#member(raw);
    return found
      ? { role: found.role, ...(await taskDefaults(found, found.isSlackAdmin)) }
      : ineligible;
  }

  async createSchedule(raw: z.input<typeof create>) {
    const input = create.safeParse(raw);
    if (!input.success) {
      const limit = input.error.issues.find(
        ({ code, path }) => code === "too_big" && path[1] === "connectionIds",
      );
      return { notice: limit?.message ?? "Check the task and try again." };
    }
    const found = await this.#workspace(input.data);
    if (!found) return { notice: membersOnly };
    const role = await found.slack.memberRole(found.workspace, found.actor.memberId);
    if (role === "lookup_failed") return { notice: modelRoleLookupError };
    if (role === "ineligible") return { notice: membersOnly };
    return createTask(found, input.data.task);
  }

  async changeSchedule(raw: z.input<typeof schedule>) {
    const input = schedule.safeParse(raw);
    if (!input.success) return { notice: "Choose a valid scheduled task and action." };
    const found = await this.#member(input.data);
    if (!found) return { notice: membersOnly };
    const { action, ...scope } = input.data;
    const result = await found.stub.changeSchedule({
      ...scope,
      ...action,
      isAdmin: found.isSlackAdmin,
    });
    return { notice: scheduleResult[result] };
  }
}
