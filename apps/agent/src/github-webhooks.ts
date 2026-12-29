import { ConfigError } from "@carl/core";
import type { OrgId, RepoReference, WorkspaceId } from "@carl/core";
import { D1GitHubInstallations } from "@carl/github";
import { slackBotWorkspace } from "@carl/slack";
import { getAgentByName } from "agents";
import { Hono } from "hono";
import { z } from "zod";
import { recordHostedGitHubDelivery } from "./github-delivery-status.js";
import { githubDeliveryId, readGitHubEvent } from "./github-events.js";
import { readBody } from "./request-body.js";
import type { ScheduleGitHubCall } from "./schedule-records.js";
import { wireGitHubAccess } from "./wiring/coding.js";
import { agentConfig, agentLogger, errorCode } from "./wiring/config.js";

const bodyLimit = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
let cachedBotWorkspace: { token: string; workspaceId: WorkspaceId } | undefined;

const installationEnvelope = z.object({ installation: z.object({ id: z.int().positive() }) });

interface GitHubScheduleReceiver {
  acceptScheduleGitHubEvent(call: ScheduleGitHubCall): Promise<void>;
}

interface Destination {
  workspaceId: WorkspaceId;
  orgId?: OrgId;
  workspace?: GitHubScheduleReceiver;
}

async function botWorkspace(token: string) {
  if (cachedBotWorkspace?.token === token) return cachedBotWorkspace.workspaceId;
  const workspaceId = await slackBotWorkspace(token);
  cachedBotWorkspace = { token, workspaceId };
  return workspaceId;
}

async function signed(body: Uint8Array<ArrayBuffer>, header: string | undefined, secret: string) {
  const hex = /^sha256=([a-f\d]{64})$/i.exec(header ?? "")?.[1];
  if (!hex) return false;
  const signature = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign("HMAC", key, body);
  return crypto.subtle.timingSafeEqual(expected, signature);
}

async function destinations(
  env: Env,
  config: ReturnType<typeof agentConfig>,
  installationId: number,
  repo: RepoReference,
  resolveBotWorkspace: () => Promise<WorkspaceId>,
): Promise<Destination[]> {
  if (config.CARL_MODE === "hosted") {
    if (!env.DB) throw new ConfigError(["DB"]);
    return new D1GitHubInstallations(env.DB).workspacesFor(installationId);
  }
  const github = wireGitHubAccess(env, config, undefined, agentLogger(config.LOG_LEVEL));
  if (!github) return [];
  const workspaceId = await resolveBotWorkspace();
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
  if (!(await workspace.hasSelfHostedGitHubSchedule(workspaceId, `${repo.owner}/${repo.repo}`)))
    return [];
  const access = await github.host.resolveRepoAccess({ ...repo, orgId: github.orgId });
  if (access.kind !== "ok" || access.installationId !== installationId) return [];
  return [{ workspaceId, workspace }];
}

export const githubWebhooks = new Hono<{ Bindings: Env }>();

githubWebhooks.onError((error, context) => {
  agentLogger().error("schedule.github.failed", { code: errorCode(error) });
  return context.text("Carl is temporarily unavailable.", 503);
});

githubWebhooks.post("/github/webhook", async (context) => {
  const config = agentConfig(context.env);
  const secret = config.GITHUB_WEBHOOK_SECRET;
  if (!secret) return context.notFound();
  const signature = context.req.header("X-Hub-Signature-256");
  if (!signature) return context.body(null, 401);
  const body = await readBody(context.req.raw, bodyLimit);
  if (!body) return context.body(null, 413);
  if (!(await signed(body, signature, secret))) return context.body(null, 401);

  const type = context.req.header("X-GitHub-Event");
  const hosted = config.CARL_MODE === "hosted";
  const receivedAt = Date.now();
  const logger = agentLogger(config.LOG_LEVEL);
  let bot: Promise<WorkspaceId> | undefined;
  const resolveBotWorkspace = () => {
    if (config.CARL_MODE === "hosted") throw new ConfigError(["SLACK_BOT_TOKEN"]);
    return (bot ??= botWorkspace(config.SLACK_BOT_TOKEN));
  };
  const record = (write: () => Promise<void>) => {
    context.executionCtx.waitUntil(
      Promise.resolve()
        .then(write)
        .catch((error: unknown) => {
          logger.error("github.delivery_status_failed", { code: errorCode(error) });
        }),
    );
  };
  const recordSelfHosted = (kind: "ping" | "event") => {
    record(async () => {
      const workspace = await getAgentByName(
        context.env.WORKSPACE_AGENT,
        await resolveBotWorkspace(),
      );
      await workspace.recordGitHubDelivery(kind, receivedAt);
    });
  };

  if (type === "ping") {
    if (!hosted) recordSelfHosted("ping");
    return context.body(null, 204);
  }
  if (type !== "issues" && type !== "pull_request") return context.body(null, 204);
  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(body));
  } catch {
    return context.body(null, 400);
  }
  if (hosted) {
    const envelope = installationEnvelope.safeParse(payload);
    if (envelope.success) {
      record(() => {
        const db = context.env.DB;
        if (!db) throw new ConfigError(["DB"]);
        return recordHostedGitHubDelivery(db, envelope.data.installation.id, receivedAt);
      });
    }
  } else recordSelfHosted("event");
  const delivery = readGitHubEvent(type, payload);
  if (!delivery) return context.body(null, 204);
  const deliveryId = githubDeliveryId.safeParse(context.req.header("X-GitHub-Delivery"));
  if (!deliveryId.success) return context.body(null, 400);

  const { installationId, event } = delivery;
  const [owner = "", repo = ""] = event.repo.split("/");
  const targets = await destinations(
    context.env,
    config,
    installationId,
    { owner, repo },
    resolveBotWorkspace,
  ).catch((error: unknown) => {
    logger.error("schedule.github.lookup_failed", { code: errorCode(error) });
    return [];
  });
  const results = await Promise.allSettled(
    targets.map(async ({ workspace: resolved, ...scope }) => {
      const workspace: GitHubScheduleReceiver =
        resolved ?? (await getAgentByName(context.env.WORKSPACE_AGENT, scope.workspaceId));
      await workspace.acceptScheduleGitHubEvent({ ...scope, event, deliveryId: deliveryId.data });
    }),
  );
  for (const [index, { workspaceId }] of targets.entries()) {
    const result = results[index];
    if (result?.status === "rejected") {
      logger.error("schedule.github.dispatch_failed", {
        workspaceId,
        code: errorCode(result.reason),
      });
    }
  }
  return context.body(null, 204);
});
