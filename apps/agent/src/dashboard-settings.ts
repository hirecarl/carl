import { brandChange, brandNotices } from "./workspace-brand.js";
import { memberId } from "@carl/core";
import type { Logger, MemberId, WorkspaceId } from "@carl/core";
import { providerKeySavedNotice } from "@carl/slack";
import { z } from "zod";
import { learningChannelIds } from "./knowledge-runtime.js";
import { limitAmountHelp, readLimitAmount } from "./limit-amount.js";
import { saveCheckedModelKey } from "./model-key-save.js";
import { memoryDeletion, modelChange } from "./workspace-home.js";
import {
  chosenMembersInput,
  keyProvider,
  workspaceInstructionsInput,
} from "./workspace-settings.js";
import type { WorkspaceAgent } from "./workspace-agent.js";

const amount = z.string().max(24);
export const settingsChange = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("always-allow"), shown: z.boolean() }),
  z.object({
    kind: z.literal("member-access"),
    mode: z.enum(["everyone", "chosen"]),
    members: chosenMembersInput,
  }),
  z.object({ kind: z.literal("instructions"), text: workspaceInstructionsInput }),
  brandChange.pick({ text: true, logo: true }).extend({ kind: z.literal("brand-kit") }),
  z.object({ kind: z.literal("model"), value: modelChange.shape.value }),
  z.object({ kind: z.literal("mode"), mode: z.enum(["credits", "own"]) }),
  z.object({ kind: z.literal("save-key"), provider: keyProvider, key: z.string().max(512) }),
  z.object({ kind: z.literal("remove-key"), provider: keyProvider }),
  memoryDeletion.pick({ channelId: true, id: true }).extend({ kind: z.literal("delete-fact") }),
  z.object({ kind: z.literal("learning"), channels: learningChannelIds }),
  z.object({ kind: z.literal("default-limit"), amount }),
  z.object({ kind: z.literal("member-limit"), member: memberId, amount }),
]);

type Change = z.output<typeof settingsChange>;
type SettingsStore = Pick<
  DurableObjectStub<WorkspaceAgent>,
  | "setAlwaysAllow"
  | "setChosenMembers"
  | "setWorkspaceInstructions"
  | "setBrandKit"
  | "setDefaultModel"
  | "setAiMode"
  | "saveModelKey"
  | "removeModelKey"
  | "deleteMemoryFact"
  | "chooseLearningChannels"
  | "setDefaultMemberLimit"
  | "setMemberLimit"
>;

export async function changeSettings(
  store: SettingsStore,
  workspaceId: WorkspaceId,
  member: MemberId,
  action: Change,
  logger: Logger,
) {
  const by = { workspaceId, setBy: member };
  switch (action.kind) {
    case "always-allow":
      return (await store.setAlwaysAllow({ ...by, shown: action.shown }))
        ? "Approval button setting saved."
        : "Only a Slack workspace admin or owner can change this setting.";
    case "member-access": {
      const members = action.mode === "everyone" ? null : action.members;
      return (await store.setChosenMembers({ ...by, members }))
        ? "Saved who can use Carl."
        : "Only a Slack workspace admin or owner can change this setting.";
    }
    case "brand-kit":
      return brandNotices(await store.setBrandKit({ ...by, text: action.text, logo: action.logo }));
    case "instructions":
      await store.setWorkspaceInstructions({ ...by, text: action.text });
      return "Workspace instructions saved.";
    case "model":
      return (await store.setDefaultModel({ ...by, value: action.value }))
        ? "Default model saved."
        : "Choose a model available in this workspace.";
    case "mode": {
      const result = await store.setAiMode({ ...by, mode: action.mode });
      const messages = {
        saved: "AI mode saved.",
        no_key: "Save a provider key before switching to your own key.",
        unavailable: "AI mode isn't available in this workspace.",
      };
      return messages[result.kind];
    }
    case "save-key": {
      const error = await saveCheckedModelKey(
        action,
        workspaceId,
        logger,
        (input) => store.saveModelKey({ ...by, input }),
        "Model key storage is unavailable. Ask whoever runs Carl to enable it.",
      );
      return error ?? { notice: providerKeySavedNotice, keySaved: true as const };
    }
    case "remove-key":
      return (await store.removeModelKey({
        workspaceId,
        provider: action.provider,
        removedBy: member,
      }))
        ? "Provider key removed."
        : "Switch to Carl credits or save another key before removing the last key.";
    case "delete-fact":
      return (await store.deleteMemoryFact({
        workspaceId,
        channelId: action.channelId,
        id: action.id,
        deletedBy: member,
      }))
        ? "Fact deleted."
        : "That fact is no longer saved.";
    case "learning":
      return (await store.chooseLearningChannels({ ...by, channels: action.channels }))
        ? "Learning channels saved."
        : "Channel learning is off for this workspace.";
    case "default-limit": {
      const limit = action.amount === "inherit" ? null : readLimitAmount(action.amount);
      if (limit === undefined) return limitAmountHelp;
      const setting =
        action.amount === "inherit"
          ? { kind: "inherit" as const }
          : limit === null
            ? { kind: "none" as const }
            : { kind: "limit" as const, amount: limit };
      await store.setDefaultMemberLimit({ ...by, setting });
      return "Default member limit saved.";
    }
    case "member-limit": {
      const limit = readLimitAmount(action.amount);
      if (limit === undefined) return limitAmountHelp;
      await store.setMemberLimit({ ...by, memberId: action.member, limit });
      return limit === null ? "Member override removed." : "Member limit saved.";
    }
  }
}
