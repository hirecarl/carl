import type { HostedAccess } from "@carl/billing";
import { memberId, microUsd, workspaceId } from "@carl/core";
import type {
  Logger,
  McpPreset,
  MemberId,
  ModelProvider,
  ModelSpec,
  OrgId,
  WorkspaceId,
} from "@carl/core";
import { modelPrice } from "@carl/metering";
import { MAX_HOME_FACTS, modelOptionValue } from "@carl/slack";
import type { HomeState, KeyProvider, ModelOption } from "@carl/slack";
import { z } from "zod";
import type { McpCrypto } from "./mcp/crypto.js";
import { checkModelKey } from "./model-key-check.js";
import type { KeyCheck } from "./model-key-check.js";
import { modelChoices, ownKeyDefault, sameModel } from "./model-choices.js";
import { errorCode } from "./wiring/config.js";
import type { RecordSetting } from "./workspace-audit.js";
import type { WorkspaceMemory } from "./workspace-memory.js";
import { keyProvider, modelKeyInput, workspaceInstructionsInput } from "./workspace-settings.js";
import type { WorkspaceSettings } from "./workspace-settings.js";

const providers = keyProvider.options;

// WorkspaceAgent RPC arguments. Callers check that the actor is an admin before changes.
export const homeRequest = z.object({ workspaceId, memberId });
export const modelChange = z.object({
  workspaceId,
  setBy: memberId,
  /** A model select option value, `provider:id`. */
  value: z.string().min(1).max(250),
});
export const modelKeyChange = z.object({
  workspaceId,
  setBy: memberId,
  input: modelKeyInput,
});
export const modelKeyRemoval = z.object({
  workspaceId,
  removedBy: memberId,
  provider: keyProvider,
});
export const memoryDeletion = z.object({
  workspaceId,
  deletedBy: memberId,
  channelId: z.string().min(1).max(32),
  id: z.int().positive(),
});

export const instructionsChange = z.object({
  workspaceId,
  setBy: memberId,
  text: workspaceInstructionsInput,
});

export const aiModeChange = z.object({
  workspaceId,
  setBy: memberId,
  mode: z.enum(["credits", "own"]),
});

type ModelKeys = Partial<Record<KeyProvider, string>>;
type ConnectionsHomeStatus = NonNullable<HomeState["connections"]["githubDelivery"]>;
type Connections = HomeState["connections"]["mcp"];

interface HomeServices {
  readonly workspace: WorkspaceId;
  readonly hosted: boolean;
  /** MODEL_PROVIDER and MODEL_ID. */
  readonly configuredModel: ModelSpec;
  /** Which providers have a key in the environment. Never the keys themselves. */
  readonly environmentKeys: Readonly<Record<ModelProvider, boolean>>;
  readonly settings: WorkspaceSettings;
  /** From MCP_TOKEN_ENCRYPTION_KEY. Without it, keys cannot be saved from Slack. */
  readonly crypto: McpCrypto | undefined;
  readonly memory: WorkspaceMemory;
  readonly connections: (org: OrgId | undefined, member: MemberId, admin: boolean) => Connections;
  /** Presets whose vendor's pre-registered OAuth client isn't set on this deployment. */
  readonly presetsNotSetUp: readonly McpPreset[];
  readonly github: boolean;
  readonly githubDelivery?: (() => Promise<ConnectionsHomeStatus>) | undefined;
  /** Hosted only: the web app's Connections page for this workspace. */
  readonly connectionsUrl?: string | undefined;
  readonly currentOrg: () => Promise<OrgId | undefined>;
  readonly audit: RecordSetting;
  /** Hosted only: the workspace's own-key switch. */
  readonly access?: HostedAccess | undefined;
  /** Hosted only: coding server jobs a day on the workspace's own key. */
  readonly sandboxDailyCap?: number | undefined;
  /** Hosted only: Carl's fee in basis points, shown in model prices on Carl's AI. */
  readonly feeBps?: number | undefined;
  readonly logger: Logger;
}

export type AiModeResult =
  { readonly kind: "saved" } | { readonly kind: "no_key" } | { readonly kind: "unavailable" };

const purpose = (provider: KeyProvider) => `model-key:${provider}`;

/** App Home settings for one workspace: default model, model keys and the state Home shows. */
export class WorkspaceHome {
  private aiChanges = Promise.resolve();

  constructor(private readonly services: HomeServices) {}

  /** Serialize mode switches and removals so own-key mode always retains a key. */
  private changeAi<T>(change: () => Promise<T>) {
    const result = this.aiChanges.then(change);
    this.aiChanges = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** A key an admin saved in App Home. Hosted workspaces use it only on their own key. */
  private stored(provider: KeyProvider) {
    const { crypto, settings } = this.services;
    return crypto !== undefined && settings.sealedKey(provider) !== undefined;
  }

  private keyStatus(provider: KeyProvider) {
    if (this.stored(provider)) return "stored" as const;
    // Hosted environment keys are Carl's own, never shown as the workspace's.
    if (this.services.hosted) return "unset" as const;
    return this.services.environmentKeys[provider] ? ("environment" as const) : ("unset" as const);
  }

  private hasKey(provider: ModelProvider, ownKey: boolean) {
    const saved = keyProvider.safeParse(provider);
    if (this.services.hosted && !ownKey) return this.services.environmentKeys[provider];
    if (saved.success) return this.keyStatus(saved.data) !== "unset";
    return !this.services.hosted && this.services.environmentKeys[provider];
  }

  private choices(ownKey: boolean) {
    const hostedCredits = this.services.hosted && !ownKey;
    return modelChoices(hostedCredits, (provider) => this.hasKey(provider, ownKey));
  }

  private model(ownKey: boolean): {
    current: ModelSpec;
    source: "workspace" | "environment" | "default";
  } {
    const options = this.choices(ownKey);
    const chosen = this.services.settings.model();
    // A choice whose key was removed falls back to configuration.
    if (chosen && options.some((spec) => sameModel(spec, chosen))) {
      return { current: chosen, source: "workspace" };
    }
    // Carl's configured model needs Carl's keys, so a workspace on its own key gets the
    // everyday model of a provider it has a key for, never the priciest.
    const fallback = ownKeyDefault(options);
    if (ownKey && fallback) return { current: fallback, source: "default" };
    return { current: this.services.configuredModel, source: "environment" };
  }

  private async isOwnKey(org: OrgId | undefined) {
    const { access } = this.services;
    return (
      org !== undefined &&
      access !== undefined &&
      (await access.ownKey(org, this.services.workspace))
    );
  }

  /**
   * Hosted, on Carl's AI: each model with its price per million tokens, Carl's fee included.
   * Elsewhere the workspace pays its provider, so no price is shown.
   */
  private priced(options: readonly ModelSpec[], ownKey: boolean): ModelOption[] {
    const { hosted, feeBps } = this.services;
    if (!hosted || ownKey || feeBps === undefined) return [...options];
    const withFee = (amount: number) => microUsd(Math.round((amount * (10_000 + feeBps)) / 10_000));
    return options.map((spec) => {
      const { input, output } = modelPrice(spec);
      return { ...spec, price: { input: withFee(input), output: withFee(output) } };
    });
  }

  /** Whether any provider has a saved key. */
  hasStoredKey() {
    return keyProvider.options.some((provider) => this.stored(provider));
  }

  private async openStoredKey(provider: KeyProvider) {
    const { crypto, settings, workspace, logger } = this.services;
    const sealed = settings.sealedKey(provider);
    if (!crypto || sealed === undefined) return;
    try {
      return await crypto.open(workspace, provider, purpose(provider), sealed);
    } catch (error) {
      logger.warn("model_key.open_failed", { provider, code: errorCode(error) });
    }
  }

  /**
   * Self-host setup page only: the provider of the model Carl uses, which an admin may have changed
   * in App Home, and whether its saved key works. The saved key stays here.
   */
  async checkStoredModelKey(
    configured: ModelProvider,
  ): Promise<{ provider: ModelProvider; check?: KeyCheck } | undefined> {
    if (this.services.hosted) return;
    const { current, source } = this.model(false);
    const provider = source === "workspace" ? current.provider : configured;
    const saved = keyProvider.safeParse(provider);
    const key = saved.success ? await this.openStoredKey(saved.data) : undefined;
    if (!saved.success || !key) return { provider };
    return { provider, check: await checkModelKey(saved.data, key) };
  }

  /**
   * For thread wiring only: the model to use, saved keys decrypted, whether the workspace is on
   * its own key, and the workspace instructions. Keys are decrypted only for self-host and for a
   * hosted workspace on its own key; in credits mode they stay sealed.
   */
  async threadModel(): Promise<{
    model: ModelSpec | undefined;
    keys: ModelKeys;
    ownKey: boolean;
    choices: readonly ModelSpec[];
    instructions: string | undefined;
  }> {
    const { settings, hosted } = this.services;
    const ownKey = hosted && (await this.isOwnKey(await this.services.currentOrg()));
    const keys: ModelKeys = {};
    for (const provider of hosted && !ownKey ? [] : providers) {
      const key = await this.openStoredKey(provider);
      if (key !== undefined) keys[provider] = key;
    }
    const { current, source } = this.model(ownKey);
    const model = source === "environment" ? undefined : current;
    const choices = this.choices(ownKey).filter(({ provider }) => {
      const keyed = keyProvider.safeParse(provider);
      return (
        (keyed.success && Boolean(keys[keyed.data])) ||
        (!ownKey && this.services.environmentKeys[provider])
      );
    });
    return { model, keys, ownKey, choices, instructions: settings.instructions() };
  }

  async state(member: MemberId, isAdmin: boolean, spend: HomeState["spend"]): Promise<HomeState> {
    const { crypto, memory, connections, github, currentOrg, access, sandboxDailyCap } =
      this.services;
    const org = await currentOrg();
    const ownKey = await this.isOwnKey(org);
    let githubDelivery: ConnectionsHomeStatus | undefined;
    try {
      githubDelivery = await this.services.githubDelivery?.();
    } catch (error) {
      this.services.logger.warn("home.github_delivery_failed", { code: errorCode(error) });
    }
    return {
      isAdmin,
      model: {
        ...this.model(ownKey),
        options: isAdmin ? this.priced(this.choices(ownKey), ownKey) : [],
        ...(this.services.hosted && !ownKey && this.services.feeBps !== undefined
          ? { feeBps: this.services.feeBps }
          : {}),
      },
      modelKeys: {
        storage: crypto !== undefined,
        providers: providers.map((provider) => ({
          provider,
          status: this.keyStatus(provider),
        })),
      },
      ...(access && sandboxDailyCap !== undefined
        ? { aiMode: { mode: ownKey ? ("own" as const) : ("credits" as const), sandboxDailyCap } }
        : {}),
      instructions: this.services.settings.instructions(),
      ...(isAdmin && {
        whoMayUse: {
          chosen: this.services.settings.chosenMembers(),
          editable: !this.services.hosted,
        },
      }),
      connections: {
        mcp: connections(org, member, isAdmin),
        notSetUp: this.services.presetsNotSetUp,
        github,
        ...(githubDelivery ? { githubDelivery } : {}),
        ownApp: !this.services.hosted,
        ...(this.services.connectionsUrl ? { webUrl: this.services.connectionsUrl } : {}),
      },
      spend,
      memory: memory.listAll(org, MAX_HOME_FACTS),
    };
  }

  async setModel({ value, setBy }: z.output<typeof modelChange>) {
    const org = await this.services.currentOrg();
    const ownKey = await this.isOwnKey(org);
    const chosen = this.choices(ownKey).find((spec) => modelOptionValue(spec) === value);
    if (!chosen) return false;
    this.services.settings.setModel(chosen, setBy, Date.now());
    this.services.audit(org, setBy, { kind: "model", model: chosen });
    this.services.logger.info("settings.model_changed", {
      memberId: setBy,
      provider: chosen.provider,
    });
    return true;
  }

  async saveKey({ input, setBy }: z.output<typeof modelKeyChange>) {
    const { crypto, settings, workspace, logger } = this.services;
    if (!crypto) return false;
    const org = await this.services.currentOrg();
    const { provider, key } = input;
    const sealed = await crypto.seal(workspace, provider, purpose(provider), key);
    settings.setSealedKey(provider, sealed, setBy, Date.now());
    this.services.audit(org, setBy, { kind: "model_key", action: "saved", provider });
    logger.info("settings.model_key_saved", { memberId: setBy, provider });
    return true;
  }

  instructions() {
    return this.services.settings.instructions();
  }

  /** Saves or clears the workspace instructions. Callers check the actor is an admin. */
  async setInstructions({ text, setBy }: z.output<typeof instructionsChange>) {
    const org = await this.services.currentOrg();
    this.services.settings.setInstructions(text, setBy, Date.now());
    this.services.audit(org, setBy, { kind: "instructions", cleared: text.length === 0 });
    this.services.logger.info("settings.instructions_changed", {
      memberId: setBy,
      characters: text.length,
    });
  }

  /**
   * Removes a saved key. A hosted workspace on its own key keeps its last key: it switches to
   * Carl's AI first, so credits are never spent without an admin choosing it.
   */
  removeKey({ provider, removedBy }: z.output<typeof modelKeyRemoval>) {
    return this.changeAi(async () => {
      const { settings, logger } = this.services;
      if (settings.sealedKey(provider) === undefined) return false;
      const org = await this.services.currentOrg();
      const others = keyProvider.options.filter((each) => each !== provider && this.stored(each));
      if (others.length === 0 && (await this.isOwnKey(org))) {
        return false;
      }
      settings.removeSealedKey(provider);
      this.services.audit(org, removedBy, { kind: "model_key", action: "removed", provider });
      logger.info("settings.model_key_removed", { memberId: removedBy, provider });
      return true;
    });
  }

  /** Hosted only: which AI this workspace runs on. Undefined on self-host. */
  async aiMode(): Promise<"credits" | "own" | undefined> {
    if (!this.services.access) return undefined;
    return (await this.isOwnKey(await this.services.currentOrg())) ? "own" : "credits";
  }

  /** Switches this workspace between Carl's credits and its own key. Admins only. */
  setAiMode({ mode, setBy }: z.output<typeof aiModeChange>): Promise<AiModeResult> {
    return this.changeAi(async () => {
      const { access, currentOrg, logger } = this.services;
      const org = await currentOrg();
      if (!access || !org) return { kind: "unavailable" };
      // Own-key mode with no key saved would leave the workspace unable to run anything.
      if (mode === "own" && !this.hasStoredKey()) return { kind: "no_key" };
      await access.setOwnKey(org, this.services.workspace, mode === "own", setBy, Date.now());
      this.services.audit(org, setBy, { kind: "ai_mode", mode });
      logger.info("settings.ai_mode_changed", { memberId: setBy, mode });
      return { kind: "saved" };
    });
  }

  async deleteFact({ channelId, id, deletedBy }: z.output<typeof memoryDeletion>) {
    const org = await this.services.currentOrg();
    const deleted = this.services.memory.deleteAsAdmin(org, channelId, id);
    if (deleted) {
      this.services.audit(org, deletedBy, { kind: "fact_forgotten", id });
      this.services.logger.info("memory.deleted_by_admin", {
        memberId: deletedBy,
        channelId,
        factId: id,
      });
    }
    return deleted;
  }
}
