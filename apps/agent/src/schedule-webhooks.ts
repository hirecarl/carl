import { scheduleWebhookBodyLimit, workspaceId } from "@carl/core";
import { getAgentByName } from "agents";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { installed, sameHost } from "./mcp/routes.js";
import { readBody } from "./request-body.js";
import { webhookSecret } from "./schedule-records.js";
import { agentConfig, agentLogger, errorCode } from "./wiring/config.js";

const params = z.object({
  workspaceId,
  scheduleId: z.string().regex(/^[a-z2-7]{6}$/),
  secret: webhookSecret,
});
const json = /^application\/json\s*(?:;|$)/i;

type WebhookContext = Context<{ Bindings: Env }>;

function failure(context: WebhookContext, status: 400 | 404 | 409 | 413 | 415, error: string) {
  return context.json({ error }, status);
}

function notFound(context: WebhookContext) {
  return failure(context, 404, "Not found.");
}

/** The body as compact JSON text, or undefined when it isn't JSON. */
function compactJson(body: Uint8Array) {
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body),
    );
    return JSON.stringify(parsed);
  } catch {
    return;
  }
}

/**
 * Starts a schedule run from an outside POST (ADR 0034). The secret in the URL is the credential.
 * Responses are small JSON and never echo the body or the secret; logs carry IDs only.
 */
export const scheduleWebhooks = new Hono<{ Bindings: Env }>();

scheduleWebhooks.onError((error, context) => {
  agentLogger().error("schedule.webhook.failed", { code: errorCode(error) });
  return context.json({ error: "Carl is temporarily unavailable." }, 503);
});

scheduleWebhooks.post("/hooks/schedules/:workspaceId/:scheduleId/:secret", async (context) => {
  const config = agentConfig(context.env);
  const target = params.safeParse(context.req.param());
  if (!config.agentUrl || !sameHost(context.req.url, config.agentUrl) || !target.success)
    return notFound(context);
  if (!json.test(context.req.header("content-type") ?? ""))
    return failure(context, 415, "Content-Type must be application/json.");
  const body = await readBody(context.req.raw, scheduleWebhookBodyLimit);
  if (!body) return failure(context, 413, "The body is larger than 16 KiB.");
  const payload = compactJson(body);
  if (payload === undefined) return failure(context, 400, "The body is not valid JSON.");
  // JSON numbers can grow when written out again, such as 1e9.
  if (payload.length > scheduleWebhookBodyLimit)
    return failure(context, 413, "The body is larger than 16 KiB.");

  const { workspaceId: team, scheduleId } = target.data;
  // Don't start a Durable Object for a workspace Carl isn't installed in.
  if (!(await installed(context.env, config, team))) return notFound(context);
  const workspace = await getAgentByName(context.env.WORKSPACE_AGENT, team);
  const result = await workspace.acceptScheduleWebhook({ ...target.data, payload });
  const logger = agentLogger(config.LOG_LEVEL);
  logger.info("schedule.webhook.received", { workspaceId: team, scheduleId, result: result.kind });
  switch (result.kind) {
    case "missing":
      return notFound(context);
    case "paused":
      return failure(context, 409, "The schedule is paused.");
    case "limited":
      return context.json({ error: "Too many runs this hour." }, 429, {
        "Retry-After": String(result.retryAfterSeconds),
      });
    case "accepted":
      return context.json({ ok: true }, 202);
  }
});
