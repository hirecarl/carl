import { NotInstalledError, workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { slackBotWorkspace } from "@carl/slack";
import { getAgentByName } from "agents";
import { Hono } from "hono";
import { agentConfig } from "../wiring/config.js";
import { modeServices } from "../wiring/mode.js";
import { connectLinkExpired } from "./browser.js";
import { McpCrypto } from "./crypto.js";
import { mcpCallbackState, mcpCallbackUrl, mcpClientMetadata, mcpClientUrl } from "./oauth.js";

/**
 * Whether a request came in on the agent's public host. A local tunnel can terminate TLS and
 * forward plain HTTP, so compare hosts only. Hosted Carl sits behind an edge Worker that forwards
 * hirecarl.com to this Worker's workers.dev address (ADR 0033), so that address counts too.
 * Links, callbacks and webhooks still need their own signed token, state or secret.
 */
export function sameHost(requestUrl: string | URL, baseUrl: string) {
  const url = new URL(requestUrl);
  return url.host === new URL(baseUrl).host || url.hostname.endsWith(".workers.dev");
}

// Give the workspace the public URL the link or callback was issued for.
function publicRequest(request: Request, baseUrl: string) {
  const url = new URL(request.url);
  const base = new URL(baseUrl);
  url.protocol = base.protocol;
  url.host = base.host;
  url.port = base.port;
  return new Request(url, request);
}

export const mcpRoutes = new Hono<{ Bindings: Env }>();

/** Whether Carl is installed in the workspace, checked before a public route wakes its agent. */
export async function installed(
  env: Env,
  config: ReturnType<typeof agentConfig>,
  workspace: WorkspaceId,
) {
  if (config.CARL_MODE === "selfhost")
    return (await slackBotWorkspace(config.SLACK_BOT_TOKEN)) === workspace;
  try {
    await modeServices(env, config).credentials(workspace);
    return true;
  } catch (error) {
    if (error instanceof NotInstalledError) return false;
    throw error;
  }
}

mcpRoutes.on(["GET", "POST"], "/mcp/connect/:token", async (context) => {
  if (context.req.raw.method === "HEAD") return context.body(null, 200);
  const config = agentConfig(context.env).mcp;
  if (!config || !sameHost(context.req.url, config.baseUrl)) return connectLinkExpired();
  const token = context.req.param("token");
  const claims = await new McpCrypto(config.secret).verify(token);
  if (!claims) return connectLinkExpired();
  const workspace = await getAgentByName(context.env.WORKSPACE_AGENT, claims.workspaceId);
  return workspace.mcpConnectLink(publicRequest(context.req.raw, config.baseUrl), token);
});

mcpRoutes.get("/mcp/client/:workspaceId", (context) => {
  const config = agentConfig(context.env).mcp;
  const url = new URL(context.req.url);
  const target = workspaceId.safeParse(context.req.param("workspaceId"));
  if (
    !config ||
    !sameHost(url, config.baseUrl) ||
    !config.baseUrl.startsWith("https:") ||
    !target.success
  )
    return connectLinkExpired();
  return Response.json({
    client_id: mcpClientUrl(config.baseUrl, target.data).href,
    ...mcpClientMetadata(mcpCallbackUrl(config.baseUrl, target.data)),
  });
});

/** Forwards an OAuth callback to the workspace it names, if Carl is installed there. */
async function forwardCallback(env: Env, request: Request, named: string | undefined) {
  const config = agentConfig(env);
  const baseUrl = config.mcp?.baseUrl;
  const url = new URL(request.url);
  const target = workspaceId.safeParse(named);
  const callback = mcpCallbackState(url);
  if (
    !baseUrl ||
    !sameHost(url, baseUrl) ||
    !target.success ||
    !callback ||
    (callback.workspace !== undefined && callback.workspace !== target.data) ||
    !(await installed(env, config, target.data))
  )
    return connectLinkExpired();
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, target.data);
  return workspace.mcpCallback(publicRequest(request, baseUrl));
}

mcpRoutes.get("/mcp/callback/:workspaceId", (context) =>
  forwardCallback(context.env, context.req.raw, context.req.param("workspaceId")),
);

// Pre-registered OAuth apps have one redirect URL; the state's nonce names the workspace.
mcpRoutes.get("/mcp/callback", (context) =>
  forwardCallback(
    context.env,
    context.req.raw,
    mcpCallbackState(new URL(context.req.url))?.workspace,
  ),
);
