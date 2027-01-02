import { brandText, memberId } from "@carl/core";
import type { MemberId, WorkspaceId } from "@carl/core";
import {
  HOME_ACTIONS,
  HOME_INPUTS,
  HOME_MODALS,
  accessModal,
  autoTopUpModal,
  brandModal,
  defaultLimitModal,
  instructionsModal,
  memberLimitModal,
  modelKeyModal,
  noticeModal,
  ownOAuthAppModal,
  readKeyModalMetadata,
  switchToOwnKeyModal,
} from "@carl/slack";
import { getAgentByName } from "agents";
import { z } from "zod";
import { publishHome } from "../home-tab.js";
import { learningChannelIds } from "../knowledge-runtime.js";
import { limitAmountHelp, readLimitAmount } from "../limit-amount.js";
import { ownAppConnect } from "../mcp/commands.js";
import { mcpSharedCallbackUrl } from "../mcp/oauth.js";
import { saveCheckedModelKey } from "../model-key-save.js";
import { brandHome } from "../workspace-brand.js";
import { slackPlatform } from "../wiring/slack.js";
import {
  chosenMembersInput,
  keyProvider,
  workspaceInstructionsInput,
} from "../workspace-settings.js";
import { inputValue, interactionKey, readField } from "./payloads.js";
import type { BlockActions, Interaction, ViewSubmission } from "./payloads.js";
import { acknowledged, inputErrors, updateModal } from "./types.js";
import type { InteractionContext, InteractionRoute } from "./types.js";

const adminsOnly = "Only workspace admins and owners can change Carl's settings.";
const aiMode = z.enum(["credits", "own"]);
const factValue = z
  .string()
  .regex(/^[A-Z0-9]{1,32}:\d{1,12}$/)
  .transform((value) => {
    const [channelId = "", id = ""] = value.split(":");
    return { channelId, id: Number(id) };
  });

interface Actor {
  readonly workspaceId: WorkspaceId;
  readonly member: MemberId;
  readonly context: InteractionContext;
}

const workspaceOf = ({ context, workspaceId }: Actor) =>
  getAgentByName(context.env.WORKSPACE_AGENT, workspaceId);

function refreshLater(actor: Actor) {
  actor.context.later("home.refresh_failed", () =>
    publishHome(actor.context, actor.workspaceId, actor.member),
  );
}

/** Slack accepts the trigger for three seconds, so the modal opens before the response. */
async function openModal(
  { context, workspaceId }: Actor,
  triggerId: string,
  view: ReturnType<typeof memberLimitModal>,
) {
  const slack = slackPlatform(context.env, context.config, context.logger);
  await slack.openModal(workspaceId, triggerId, view);
  return acknowledged();
}

async function handleAction(actor: Actor, payload: BlockActions) {
  const [action] = payload.actions;
  const { workspaceId, member } = actor;
  switch (action?.action_id) {
    case HOME_ACTIONS.openKey:
      return openModal(
        actor,
        payload.trigger_id,
        modelKeyModal(readField(keyProvider, action.value)),
      );
    case HOME_ACTIONS.openOwnOAuthApp: {
      const { config } = actor.context;
      if (config.CARL_MODE !== "selfhost" || !config.mcp) return acknowledged();
      return openModal(
        actor,
        payload.trigger_id,
        ownOAuthAppModal(mcpSharedCallbackUrl(config.mcp.baseUrl)),
      );
    }
    case HOME_ACTIONS.removeKey: {
      const provider = readField(keyProvider, action.value);
      await (await workspaceOf(actor)).removeModelKey({ workspaceId, removedBy: member, provider });
      break;
    }
    case HOME_ACTIONS.openLimit:
      return openModal(actor, payload.trigger_id, memberLimitModal());
    case HOME_ACTIONS.openDefaultLimit:
      return openModal(actor, payload.trigger_id, defaultLimitModal());
    case HOME_ACTIONS.openAutoTopUp: {
      const current = await (
        await workspaceOf(actor)
      ).autoTopUpHome({ workspaceId, memberId: member });
      if (!current) return acknowledged();
      return openModal(actor, payload.trigger_id, autoTopUpModal(current));
    }
    case HOME_ACTIONS.openAccess: {
      const chosen = await (await workspaceOf(actor)).chosenMembers(workspaceId);
      return openModal(actor, payload.trigger_id, accessModal({ chosen }));
    }
    case HOME_ACTIONS.openBrand: {
      if (actor.context.config.CARL_MODE !== "selfhost") return acknowledged();
      const kit = await (await workspaceOf(actor)).brandKit(workspaceId);
      return openModal(actor, payload.trigger_id, brandModal(brandHome(kit)));
    }
    case HOME_ACTIONS.openInstructions: {
      const instructions = await (await workspaceOf(actor)).workspaceInstructions(workspaceId);
      return openModal(actor, payload.trigger_id, instructionsModal(instructions));
    }
    case HOME_ACTIONS.selectModel: {
      const value = readField(z.string().min(1), action.selected_option?.value);
      await (await workspaceOf(actor)).setDefaultModel({ workspaceId, setBy: member, value });
      break;
    }
    case HOME_ACTIONS.learningChannels: {
      const channels = readField(learningChannelIds, action.selected_conversations ?? []);
      await (
        await workspaceOf(actor)
      ).chooseLearningChannels({ workspaceId, setBy: member, channels });
      break;
    }
    case HOME_ACTIONS.selectAiMode: {
      const mode = readField(aiMode, action.selected_option?.value);
      const result = await (
        await workspaceOf(actor)
      ).setAiMode({ workspaceId, setBy: member, mode });
      if (result.kind === "no_key") {
        // Slack has already moved the switch, so Home is published again to put it back until
        // a key is saved. The add-key step opens right away and switches once the key is in.
        refreshLater(actor);
        return openModal(actor, payload.trigger_id, modelKeyModal(undefined, true));
      }
      break;
    }
    case HOME_ACTIONS.deleteMemory: {
      const { channelId, id } = readField(factValue, action.value);
      await (
        await workspaceOf(actor)
      ).deleteMemoryFact({
        workspaceId,
        deletedBy: member,
        channelId,
        id,
      });
      break;
    }
    default:
      actor.context.logger.debug("home.action.unknown", { workspaceId });
      return acknowledged();
  }
  refreshLater(actor);
  return acknowledged();
}

async function saveKey(actor: Actor, view: ViewSubmission["view"]) {
  const { provider, switchToOwn } = readKeyModalMetadata(view.private_metadata);
  const { workspaceId, member } = actor;
  const workspace = await workspaceOf(actor);
  const error = await saveCheckedModelKey(
    {
      provider: provider ?? inputValue(view, HOME_INPUTS.provider),
      key: inputValue(view, HOME_INPUTS.key) ?? "",
    },
    workspaceId,
    actor.context.logger,
    (input) => workspace.saveModelKey({ workspaceId, setBy: member, input }),
    "Set MCP_TOKEN_ENCRYPTION_KEY to store model keys from Slack.",
  );
  if (error) return inputErrors({ [HOME_INPUTS.key]: error });
  if (switchToOwn) {
    await workspace.setAiMode({ workspaceId, setBy: member, mode: "own" });
  } else if ((await workspace.aiMode(workspaceId)) === "credits") {
    // On Carl's AI a saved key does nothing yet, so the admin is asked whether to switch now.
    refreshLater(actor);
    return updateModal(switchToOwnKeyModal());
  }
  return undefined;
}

async function saveOwnOAuthApp(actor: Actor, view: ViewSubmission["view"]) {
  const action = ownAppConnect.safeParse({
    kind: "connect-own-app",
    target: inputValue(view, HOME_INPUTS.mcpUrl)?.trim(),
    private: inputValue(view, HOME_INPUTS.mcpVisibility) === "private",
    app: {
      clientId: inputValue(view, HOME_INPUTS.clientId),
      clientSecret: inputValue(view, HOME_INPUTS.clientSecret),
      scopes: inputValue(view, HOME_INPUTS.scopes),
    },
  });
  if (!action.success)
    return inputErrors({ [HOME_INPUTS.mcpUrl]: "Check the server URL and OAuth app details." });
  const result = await (
    await workspaceOf(actor)
  ).mcpHomeConnect({
    actor: { memberId: actor.member },
    action: action.data,
  });
  if (result.kind === "message") return inputErrors({ [HOME_INPUTS.mcpUrl]: result.text });
  refreshLater(actor);
  return updateModal(
    noticeModal("OAuth app saved", `<${result.url}|Sign in to connect the MCP server>`),
  );
}

async function saveLimit(actor: Actor, view: ViewSubmission["view"], isDefault: boolean) {
  const limit = readLimitAmount(inputValue(view, HOME_INPUTS.amount) ?? "");
  if (limit === undefined) return inputErrors({ [HOME_INPUTS.amount]: limitAmountHelp });
  const { workspaceId, member: setBy } = actor;
  const workspace = await workspaceOf(actor);
  if (isDefault) {
    const setting =
      limit === null ? { kind: "none" as const } : { kind: "limit" as const, amount: limit };
    await workspace.setDefaultMemberLimit({ workspaceId, setBy, setting });
    return undefined;
  }
  const target = memberId.safeParse(inputValue(view, HOME_INPUTS.member));
  if (!target.success) return inputErrors({ [HOME_INPUTS.member]: "Choose a member." });
  await workspace.setMemberLimit({ workspaceId, memberId: target.data, setBy, limit });
  return undefined;
}

async function saveInstructions(actor: Actor, view: ViewSubmission["view"]) {
  const text = workspaceInstructionsInput.safeParse(
    inputValue(view, HOME_INPUTS.instructions) ?? "",
  );
  if (!text.success) {
    const message = text.error.issues[0]?.message ?? "Shorten the instructions.";
    return inputErrors({ [HOME_INPUTS.instructions]: message });
  }
  const { workspaceId, member } = actor;
  await (
    await workspaceOf(actor)
  ).setWorkspaceInstructions({ workspaceId, setBy: member, text: text.data });
  return undefined;
}

async function saveBrand(actor: Actor, view: ViewSubmission["view"]) {
  if (actor.context.config.CARL_MODE !== "selfhost") return undefined;
  const text = {
    colors: inputValue(view, HOME_INPUTS.brandColors) ?? "",
    font: inputValue(view, HOME_INPUTS.brandFont) ?? "",
    tone: inputValue(view, HOME_INPUTS.brandTone) ?? "",
  };
  const checked = brandText.safeParse(text);
  if (!checked.success) {
    const [issue] = checked.error.issues;
    const blocks = {
      colors: HOME_INPUTS.brandColors,
      font: HOME_INPUTS.brandFont,
      tone: HOME_INPUTS.brandTone,
    };
    const field = z.enum(["colors", "font", "tone"]).catch("colors").parse(issue?.path[0]);
    return inputErrors({ [blocks[field]]: issue?.message ?? "Check the brand kit." });
  }
  const { workspaceId, member: setBy } = actor;
  await (await workspaceOf(actor)).setBrandKit({ workspaceId, setBy, text });
  return undefined;
}

async function saveAccess(actor: Actor, view: ViewSubmission["view"]) {
  const mode = readField(z.enum(["everyone", "chosen"]), inputValue(view, HOME_INPUTS.access));
  const picked = view.state.values[HOME_INPUTS.chosen]?.[HOME_INPUTS.chosen]?.selected_users;
  const members = mode === "everyone" ? null : readField(chosenMembersInput, picked ?? []);
  const { workspaceId, member: setBy } = actor;
  await (await workspaceOf(actor)).setChosenMembers({ workspaceId, setBy, members });
}

const autoTopUpRefusals = {
  no_card: "Buy a credit pack in the dashboard once to save a card first.",
  blocked_region: "Carl credits are not available in your billing region.",
  not_installed: "Connect this workspace to a Carl organization first.",
};

async function saveAutoTopUp(actor: Actor, view: ViewSubmission["view"]) {
  const field = (id: string) => inputValue(view, id) ?? "";
  const enabled = field(HOME_INPUTS.enabled) === "on" ? "on" : "off";
  const { workspaceId, member: setBy } = actor;
  const result = await (
    await workspaceOf(actor)
  ).saveAutoTopUp({
    workspaceId,
    setBy,
    input: {
      enabled,
      threshold: field(HOME_INPUTS.threshold).slice(0, 16),
      amount: field(HOME_INPUTS.amount).slice(0, 16),
      monthlyCap: field(HOME_INPUTS.monthlyCap).slice(0, 16),
    },
  });
  if (result.kind === "saved") return undefined;
  if (result.kind === "invalid") {
    const { threshold, amount, monthlyCap } = result.errors;
    return inputErrors({
      ...(threshold && { [HOME_INPUTS.threshold]: threshold }),
      ...(amount && { [HOME_INPUTS.amount]: amount }),
      ...(monthlyCap && { [HOME_INPUTS.monthlyCap]: monthlyCap }),
    });
  }
  return inputErrors({ [HOME_INPUTS.enabled]: autoTopUpRefusals[result.kind] });
}

async function handleSubmission(actor: Actor, { view }: ViewSubmission) {
  let failed: Response | undefined;
  switch (view.callback_id) {
    case HOME_MODALS.key:
      failed = await saveKey(actor, view);
      break;
    case HOME_MODALS.ownOAuthApp:
      return saveOwnOAuthApp(actor, view);
    case HOME_MODALS.limit:
      failed = await saveLimit(actor, view, false);
      break;
    case HOME_MODALS.defaultLimit:
      failed = await saveLimit(actor, view, true);
      break;
    case HOME_MODALS.autoTopUp:
      failed = await saveAutoTopUp(actor, view);
      break;
    case HOME_MODALS.access:
      await saveAccess(actor, view);
      break;
    case HOME_MODALS.brand:
      failed = await saveBrand(actor, view);
      break;
    case HOME_MODALS.instructions:
      failed = await saveInstructions(actor, view);
      break;
    case HOME_MODALS.switchToOwn: {
      const { workspaceId, member: setBy } = actor;
      await (await workspaceOf(actor)).setAiMode({ workspaceId, setBy, mode: "own" });
      break;
    }
    default:
      actor.context.logger.debug("home.submission.unknown", { workspaceId: actor.workspaceId });
      return acknowledged();
  }
  if (failed) return failed;
  // An empty response closes the modal.
  refreshLater(actor);
  return acknowledged();
}

/** Re-checks admin status on every action: the view a member holds proves nothing. */
function refuse(actor: Actor, payload: Interaction) {
  actor.context.logger.warn("home.action.refused", {
    workspaceId: actor.workspaceId,
    memberId: actor.member,
    action: interactionKey(payload),
  });
  if (payload.type === "block_actions") {
    refreshLater(actor);
    return acknowledged();
  }
  const [block = HOME_INPUTS.amount] = Object.keys(payload.view.state.values);
  return inputErrors({ [block]: adminsOnly });
}

export const homeRoute: InteractionRoute = {
  prefix: "home:",
  async handle(payload, context) {
    const actor = { workspaceId: payload.team.id, member: payload.user.id, context };
    const workspace = await workspaceOf(actor);
    if (!(await workspace.isWorkspaceAdmin(actor.workspaceId, actor.member))) {
      return refuse(actor, payload);
    }
    return payload.type === "block_actions"
      ? handleAction(actor, payload)
      : handleSubmission(actor, payload);
  },
};
