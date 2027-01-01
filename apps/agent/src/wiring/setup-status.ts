import { withAbort, workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { getAgentByName } from "agents";
import { z } from "zod";
import { checkModelKey } from "../model-key-check.js";
import type { KeyCheck } from "../model-key-check.js";
import { agentLogger, errorCode } from "./config.js";
import type { agentConfig } from "./config.js";
import { environmentModelKeys } from "./model.js";

type SelfHostConfig = Extract<ReturnType<typeof agentConfig>, { CARL_MODE: "selfhost" }>;

export interface SetupStatus {
  readonly slack: KeyCheck;
  readonly model: KeyCheck | "missing" | "skipped";
  readonly events: "received" | "last-day" | "last-week" | "stale" | "none" | "unchecked";
}

const slackAuth = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), team_id: workspaceId }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const rejectedToken = new Set([
  "account_inactive",
  "invalid_auth",
  "not_allowed_token_type",
  "not_authed",
  "token_expired",
  "token_revoked",
]);
const checkBudgetMs = 3_000;
const cacheMs = 60_000;
const dayMs = 24 * 60 * 60_000;
const weekMs = 7 * dayMs;

async function testSlack(
  token: string,
  signal: AbortSignal,
): Promise<{ status: "ok"; workspace: WorkspaceId } | { status: "rejected" | "unchecked" }> {
  const response = await fetch("https://slack.com/api/auth.test", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    signal,
    redirect: "manual",
  });
  if (!response.ok) {
    await response.body?.cancel();
    return {
      status: response.status === 401 || response.status === 403 ? "rejected" : "unchecked",
    };
  }
  const result = slackAuth.parse(await response.json());
  if (result.ok) return { status: "ok", workspace: result.team_id };
  return { status: rejectedToken.has(result.error) ? "rejected" : "unchecked" };
}

async function bounded<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T | "unchecked"> {
  try {
    return await withAbort(signal, run);
  } catch (error) {
    agentLogger().warn("setup.status.failed", { code: errorCode(error) });
    return "unchecked";
  }
}

function unavailableStatus(
  provider: SelfHostConfig["MODEL_PROVIDER"],
  slack: Exclude<KeyCheck, "ok">,
): SetupStatus {
  return {
    slack,
    model: provider === "bedrock" ? "skipped" : "unchecked",
    events: "unchecked",
  };
}

async function checkStatus(
  namespace: Env["WORKSPACE_AGENT"],
  token: string,
  provider: SelfHostConfig["MODEL_PROVIDER"],
  keys: ReturnType<typeof environmentModelKeys>,
): Promise<SetupStatus> {
  const signal = AbortSignal.timeout(checkBudgetMs);
  const slack = await bounded(signal, () => testSlack(token, signal));
  if (slack === "unchecked") return unavailableStatus(provider, slack);
  if (slack.status !== "ok") return unavailableStatus(provider, slack.status);
  const workspace = getAgentByName(namespace, slack.workspace);
  const [model, events] = await Promise.all([
    bounded<SetupStatus["model"]>(signal, async () => {
      const agent = await workspace;
      signal.throwIfAborted();
      const used = await agent.checkSetupModelKey(slack.workspace, provider);
      signal.throwIfAborted();
      if (!used) return "unchecked";
      if (used.check) return used.check;
      if (used.provider === "bedrock") return "skipped";
      const key = keys[used.provider];
      return key ? checkModelKey(used.provider, key) : "missing";
    }),
    bounded<SetupStatus["events"]>(signal, async () => {
      const agent = await workspace;
      const received = await agent.readSetupSlackEvent();
      if (typeof received !== "number") return received;
      const age = Date.now() - received;
      if (age <= dayMs) return "last-day";
      if (age <= weekMs) return "last-week";
      return "stale";
    }),
  ]);
  return { slack: slack.status, model, events };
}

// One entry per isolate. Cold isolates and other regions may run their own checks.
let cached:
  | {
      settings: string;
      expires: number;
      result: Promise<SetupStatus>;
    }
  | undefined;

export async function setupStatus(env: Env, config: SelfHostConfig) {
  const { SLACK_BOT_TOKEN: token, MODEL_PROVIDER: provider } = config;
  const keys = environmentModelKeys(config);
  const settings = JSON.stringify([token, provider, keys]);
  const now = Date.now();
  if (cached?.settings === settings && cached.expires > now) {
    // Each caller has its own deadline, because a cancelled request can leave its check unfinished.
    const { result } = cached;
    const status = await bounded(AbortSignal.timeout(checkBudgetMs), () => result);
    if (status !== "unchecked") return status;
    // The check has the same deadline, so its request was cancelled. Let the next one start over.
    if (cached.result === result) cached = undefined;
    return unavailableStatus(provider, status);
  }
  cached = {
    settings,
    expires: now + cacheMs,
    result: checkStatus(env.WORKSPACE_AGENT, token, provider, keys),
  };
  return cached.result;
}
