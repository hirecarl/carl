import { AutoTopUps, HostedAccess, deleteWorkspaceRows, wipeBilling } from "@carl/billing";
import type { MediaServices, ModelProvider, WipeBilling } from "@carl/core";
import { ConfigError, NotInstalledError } from "@carl/core";
import type { Logger, MemberId, MicroUsd, ModelKeyProvider, OrgId, WorkspaceId } from "@carl/core";
import { D1SlackInstallations, SlackChannels, importTokenKey } from "@carl/slack";
import { getAgentByName } from "agents";
import { z } from "zod";
import { errorCode } from "./config.js";
import type { agentConfig } from "./config.js";
import { selfHostIdentity, selfHostLearningInstall } from "./knowledge-install.js";
import type { KnowledgeInstall } from "./knowledge-install.js";
import { mediaServices } from "../media/services.js";
import { ByokModelKeyProvider, PlatformModelKeyProvider, environmentModelKeys } from "./model.js";
import { hostedBilling, selfHostBilling } from "./workspace.js";
import type { WorkspaceBilling, WorkspaceServices } from "./workspace.js";

type AgentConfig = ReturnType<typeof agentConfig>;
type StoredModelKeys = Partial<Record<"anthropic" | "google" | "openai" | "openrouter", string>>;

interface ModeServices {
  credentials(
    workspace: WorkspaceId,
  ): Promise<{ token: string; orgId?: OrgId; learningAllowed: boolean }>;
  scheduleSlackInstall(workspace: WorkspaceId): Promise<
    | {
        botUserId: MemberId;
        orgId?: OrgId;
        installedAt?: number;
        url?: string;
      }
    | undefined
  >;
  /** Hosted only: the member who installed Carl, who also counts as an admin. */
  installer(workspace: WorkspaceId): Promise<MemberId | undefined>;
  /** Self-host only: DEFAULT_MEMBER_LIMIT_USD, used when the workspace has no stored default. */
  defaultMemberLimit?: MicroUsd;
  learningAllowed(workspace: WorkspaceId): Promise<boolean>;
  learningInstall(workspace: WorkspaceId): Promise<KnowledgeInstall | undefined>;
  learningWorkspaces(after: string): Promise<readonly WorkspaceId[]>;
  retryKnowledgeWipes?: (logger: Logger) => Promise<void>;
  removeInstallation: (workspace: WorkspaceId, occurredAt: number) => Promise<void>;
  /**
   * `stored` holds keys saved in App Home. Self-host lets them win over the environment's. Hosted
   * uses Carl's keys, unless the workspace runs on its own key: then only `stored` is used.
   */
  models(fetcher?: typeof fetch, stored?: StoredModelKeys, ownKey?: boolean): ModelKeyProvider;
  /** Images and speech with the same keys as `models`. `chat` is the task's model provider. */
  media(
    chat: ModelProvider,
    stored: StoredModelKeys,
    ownKey: boolean,
    fetcher?: typeof fetch,
  ): MediaServices;
  billing(services: WorkspaceServices): WorkspaceBilling;
  /** Hosted only: what a workspace wipe does outside the agent's own storage (ADR 0059). */
  wipe?: {
    billing(workspace: WorkspaceId, org: OrgId): Promise<WipeBilling>;
    /** The organization Carl is installed for, or undefined after an uninstall. */
    installedOrg(workspace: WorkspaceId): Promise<OrgId | undefined>;
    /** Revokes the bot token and deletes the D1 rows. Safe to run again. */
    remove(workspace: WorkspaceId, org: OrgId, startedAt: number): Promise<void>;
  };
  /** Hosted only: auto top-up settings, shared with the web dashboard through D1. */
  autoTopUps?: AutoTopUps;
  /** Hosted only: the organization's plan and own-key switch, shared with the web through D1. */
  access?: HostedAccess;
  topUpUrl?: string;
}

const d1Binding = z.custom<D1Database>(
  (db) =>
    typeof db === "object" &&
    db !== null &&
    "prepare" in db &&
    typeof db.prepare === "function" &&
    "batch" in db &&
    typeof db.batch === "function",
);
let cachedTokenKey: { secret: string; key: Promise<CryptoKey> } | undefined;

function tokenKey(secret: string): Promise<CryptoKey> {
  if (cachedTokenKey?.secret !== secret) {
    cachedTokenKey = { secret, key: importTokenKey(secret) };
  }
  return cachedTokenKey.key;
}

export function modeServices(env: Env, config: AgentConfig): ModeServices {
  const keys = environmentModelKeys(config);
  if (config.CARL_MODE === "selfhost") {
    return {
      async scheduleSlackInstall(workspace) {
        const { team_id, user_id, url } = await selfHostIdentity(config.SLACK_BOT_TOKEN);
        if (team_id === workspace) return { botUserId: user_id, url };
      },
      credentials: () => Promise.resolve({ token: config.SLACK_BOT_TOKEN, learningAllowed: true }),
      installer: () => Promise.resolve(undefined),
      ...(config.DEFAULT_MEMBER_LIMIT_USD === undefined
        ? {}
        : { defaultMemberLimit: config.DEFAULT_MEMBER_LIMIT_USD }),
      learningAllowed: () => Promise.resolve(true),
      learningInstall: (workspace) =>
        selfHostLearningInstall(config.SLACK_BOT_TOKEN, workspace, config.CARL_ADMIN_USER_ID),
      async learningWorkspaces(after) {
        if (after) return [];
        try {
          return [(await selfHostIdentity(config.SLACK_BOT_TOKEN)).team_id];
        } catch (error) {
          if (error instanceof NotInstalledError) return [];
          throw error;
        }
      },
      async removeInstallation(team, occurredAt) {
        const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
        // Slack's event times are whole seconds. Anything later belongs to a new install.
        const since = occurredAt + 1_000;
        await workspace.clearKnowledge(team, occurredAt, undefined, undefined, since);
      },
      models: (fetcher, stored = {}) => new ByokModelKeyProvider(keys, stored, fetcher),
      media: (chat, stored, _ownKey, fetcher) =>
        mediaServices(
          { google: stored.google ?? keys.google, openai: stored.openai ?? keys.openai },
          chat,
          "selfhost",
          fetcher,
        ),
      billing: (services) => selfHostBilling(config.MONTHLY_CAP_USD, services),
    };
  }

  const db = d1Binding.safeParse(env.DB);
  if (!db.success) throw new ConfigError(["DB"]);
  const database = db.data;
  const access = new HostedAccess(database);
  const keySecret = config.SLACK_TOKEN_ENCRYPTION_KEY;
  async function installations() {
    return new D1SlackInstallations(database, await tokenKey(keySecret));
  }

  async function wipeKnowledge(
    store: D1SlackInstallations,
    wipe: NonNullable<Awaited<ReturnType<D1SlackInstallations["remove"]>>>,
  ) {
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, wipe.teamId);
    const generation =
      wipe.consentedAt === null ? undefined : `${wipe.orgId}:${String(wipe.consentedAt)}`;
    // A retried wipe can run after the same organization reinstalled Carl.
    const current = await store.find(wipe.teamId);
    const reinstalledAt = current?.orgId === wipe.orgId ? current.installedAt : undefined;
    await workspace.clearKnowledge(
      wipe.teamId,
      wipe.installedAt,
      wipe.orgId,
      generation,
      reinstalledAt,
    );
    await store.completeKnowledgeWipe(wipe);
    return workspace;
  }

  return {
    async scheduleSlackInstall(team) {
      return (await installations()).find(team);
    },
    async credentials(team) {
      return (await installations()).credentials(team);
    },
    async installer(team) {
      return (await installations()).installer(team);
    },
    async learningAllowed(team) {
      return (await installations()).learningAllowed(team);
    },
    async learningInstall(team) {
      const install = await (await installations()).learningInstall(team);
      return (
        install && { ...install, generation: `${install.orgId}:${String(install.consentedAt)}` }
      );
    },
    async learningWorkspaces(after) {
      return (await installations()).learningWorkspaces(after);
    },
    async retryKnowledgeWipes(logger) {
      const store = await installations();
      for (const wipe of await store.pendingKnowledgeWipes()) {
        try {
          await wipeKnowledge(store, wipe);
        } catch (error) {
          logger.error("knowledge.wipe.failed", {
            workspaceId: wipe.teamId,
            code: errorCode(error),
          });
        }
      }
    },
    async removeInstallation(team, occurredAt) {
      const store = await installations();
      const removed = await store.remove(team, occurredAt);
      if (removed) {
        const workspace = await wipeKnowledge(store, removed);
        await workspace.clearChannelMemory(team, removed.orgId);
      }
    },
    models: (fetcher, stored = {}, ownKey = false) =>
      // On their own key a workspace never touches Carl's keys, not even as a fallback.
      ownKey
        ? new ByokModelKeyProvider({}, stored, fetcher)
        : new PlatformModelKeyProvider(
            keys,
            config.AI_GATEWAY_BASE_URL,
            fetcher,
            config.OPENAI_BASE_URL,
          ),
    media: (chat, stored, ownKey, fetcher) =>
      ownKey
        ? mediaServices(stored, chat, "own-key", fetcher)
        : mediaServices(
            {
              google: keys.google,
              // A custom OpenAI endpoint has its own model names and prices, so no media there.
              openai: config.OPENAI_BASE_URL ? undefined : keys.openai,
            },
            chat,
            "hosted",
            fetcher,
          ),
    billing: (services) =>
      hostedBilling(
        {
          database,
          access,
          installations,
          feeBps: config.CARL_FEE_BPS,
          ...(config.PLAN_LAUNCH_AT !== undefined && { planLaunchAt: config.PLAN_LAUNCH_AT }),
        },
        { sandboxDaily: config.BYOK_SANDBOX_DAILY_CAP, toolDaily: config.BYOK_TOOL_DAILY_CAP },
        services,
      ),
    wipe: {
      billing: (team, org) => wipeBilling(database, team, org),
      async installedOrg(team) {
        return (await (await installations()).find(team))?.orgId;
      },
      async remove(team, org, startedAt) {
        const store = await installations();
        const current = await store.find(team);
        // A newer install keeps its token: it was made after the wipe started.
        if (current?.orgId === org && current.installedAt <= startedAt)
          await new SlackChannels((await store.credentials(team)).token).revoke();
        await deleteWorkspaceRows(database, { team, org, startedAt });
      },
    },
    autoTopUps: AutoTopUps.forD1(database),
    access,
    ...(config.CARL_WEB_URL ? { topUpUrl: new URL("/app/billing", config.CARL_WEB_URL).href } : {}),
  };
}
