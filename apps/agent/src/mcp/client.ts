import {
  checkOutboundUrl,
  guardedMcpFetch,
  mcpInputSchema,
  mcpPresets,
  mcpResultLimit,
  truncateUtf8,
} from "@carl/core";
import type { Logger, McpArguments, McpToolResult } from "@carl/core";
import { Validator } from "@cfworker/json-schema";
import { MCPAuthorizationRequiredError } from "agents/mcp/client";
import type { MCPClientManager } from "agents/mcp/client";
import { z } from "zod";
import { safeMcpHttpResponse } from "./http.js";
import { EncryptedMcpOAuthProvider, keyRejected } from "./oauth.js";
import { toolAnnotations } from "./store.js";
import type { McpConnection, McpStore, McpToolRow } from "./store.js";

/**
 * A tool with a larger input schema is Off. Schemas are only stored, searched and used to validate
 * calls; the model sees a short summary. Google Calendar's `create_event` is about 9.5 KiB.
 */
const schemaLimit = 32 * 1024;
const requestTimeout = 20_000;
const encoder = new TextEncoder();

class BearerRejected extends Error {}

export const refused = (code: string, message: string): McpToolResult => ({
  ok: false,
  code,
  message,
});

/**
 * Why the arguments don't fit the stored schema, or undefined when they do. The validator's
 * messages name locations, types and schema values, never the argument values themselves.
 */
export function argumentProblem(schema: string, args: McpArguments): string | undefined {
  const mismatch = "The arguments do not match the tool's input schema.";
  try {
    const parsed = mcpInputSchema.parse(JSON.parse(schema));
    const { valid, errors } = new Validator(parsed, "2020-12", true).validate(args);
    if (valid) return;
    const deepest = errors.reduce<(typeof errors)[number] | undefined>(
      (best, error) =>
        !best || error.keywordLocation.length > best.keywordLocation.length ? error : best,
      undefined,
    );
    if (!deepest) return mismatch;
    const where = deepest.instanceLocation.replace(/^#\/?/, "") || "the top level";
    return truncateUtf8(`${mismatch} At ${where}: ${deepest.error}`, 400);
  } catch {
    return mismatch;
  }
}

/** A request to the MCP endpoint itself that carries no token. */
function unsignedServerCall(input: RequestInfo | URL, init: RequestInit | undefined, url: URL) {
  const request = input instanceof Request ? input : undefined;
  const target = new URL(input instanceof Request ? input.url : input);
  const headers = new Headers(init?.headers ?? request?.headers);
  return target.href === url.href && !headers.has("authorization");
}

const oauthErrors =
  /\b(invalid_client|invalid_grant|invalid_request|invalid_scope|invalid_target|unauthorized_client|unsupported_grant_type|access_denied|server_error|temporarily_unavailable)\b/;

/** An OAuth error code, or a fixed label, from the SDK's sign-in error text. */
function authErrorCode(error: string | undefined) {
  if (!error) return "unknown";
  const code = oauthErrors.exec(error)?.[1];
  if (code) return code;
  if (/during authorization/i.test(error)) return "interrupted";
  if (/state/i.test(error)) return "state";
  return "other";
}

const rpcBody = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().regex(/^[a-z/_]{1,40}$/i),
});

/** The JSON-RPC request of an MCP request body, when it names a plain method. */
function rpcRequest(body: unknown) {
  if (typeof body !== "string") return;
  try {
    return rpcBody.safeParse(JSON.parse(body)).data;
  } catch {
    return;
  }
}

/** Lists Carl can do without: tools are what a connection is for. */
const optionalLists = new Set(["resources/list", "resources/templates/list", "prompts/list"]);

export class WorkspaceMcpClient {
  private readonly guardedFetch;
  /** Each connection's last failed MCP request, as `http_<status>[:<method>]`. */
  private readonly httpFailures = new Map<string, string>();

  constructor(
    private readonly manager: MCPClientManager,
    private readonly store: McpStore,
    private readonly allowPrivate: boolean,
    private readonly provider: (row: McpConnection) => EncryptedMcpOAuthProvider,
    private readonly logger: Logger,
  ) {
    this.guardedFetch = guardedMcpFetch({ allowPrivate });
  }

  async register(row: McpConnection, restoreFlow = false) {
    const id = row.sdk_server_id;
    const existing = this.manager.mcpConnections[id];
    if (existing) return existing;

    const provider = this.provider(row);
    const saved = this.manager.listServers().find(({ id: serverId }) => serverId === id);
    const authUrl = restoreFlow ? (saved?.auth_url ?? undefined) : undefined;
    const clientId = saved?.client_id ?? undefined;
    const url = checkOutboundUrl(row.url, { allowPrivate: this.allowPrivate });
    // The SDK also blocks private literals. For local development only, set the
    // live destination after its inert registration and before any handshake.
    let registrationUrl = url.href;
    if (this.allowPrivate) {
      try {
        checkOutboundUrl(url, { allowPrivate: false });
      } catch {
        registrationUrl = "https://carl-local.invalid/";
      }
    }

    await this.manager.registerServer(id, {
      url: registrationUrl,
      name: row.name,
      callbackUrl: provider.redirectUrl,
      ...(clientId ? { clientId } : {}),
      ...(authUrl ? { authUrl } : {}),
      retry: { maxAttempts: 1 },
      client: {
        listChanged: {
          tools: {
            onChanged: (error, tools) => {
              const current = this.manager.mcpConnections[id];
              if (
                current?.options.transport.authProvider !== provider ||
                current.connectionState !== "ready" ||
                this.store.get(row.id)?.status !== "active"
              )
                return;
              if (error || !tools) {
                this.logger.warn("mcp.tools.refresh_failed", { connectionId: row.id });
                return;
              }
              this.cache(row).catch(() => {
                this.logger.warn("mcp.tools.refresh_failed", { connectionId: row.id });
              });
            },
          },
        },
      },
      transport: {
        type: "streamable-http",
        authProvider: provider,
        fetch: async (input, init) => {
          const response = await this.guardedFetch(input, init);
          const request = response.ok ? undefined : rpcRequest(init?.body);
          const optional =
            request?.id !== undefined && optionalLists.has(request.method) ? request : undefined;
          if (!response.ok && response.status !== 401 && !optional) {
            const method = request?.method;
            this.httpFailures.set(
              row.id,
              `http_${String(response.status)}${method ? `:${method}` : ""}`,
            );
          }
          if (row.auth === "bearer" && [401, 403].includes(response.status)) {
            await response.body?.cancel();
            throw new BearerRejected(keyRejected);
          }
          // Some servers fail a list they advertise (Apollo 404s resource templates).
          // Answer it as unsupported, which discovery treats as an empty list.
          if (optional && response.status !== 401) {
            await response.body?.cancel();
            this.logger.warn("mcp.discover.list_skipped", {
              connectionId: row.id,
              method: optional.method,
              status: response.status,
            });
            return Response.json({
              jsonrpc: "2.0",
              id: optional.id,
              error: { code: -32601, message: "List unavailable" },
            });
          }
          // Some servers answer discovery unsigned. A configured app always starts with sign-in.
          if (provider.signInFirst && response.ok && unsignedServerCall(input, init, url)) {
            await response.body?.cancel();
            return new Response(null, { status: 401 });
          }
          return safeMcpHttpResponse(response);
        },
      },
    });
    const connection = this.manager.mcpConnections[id];
    if (!connection) throw new Error("MCP registration failed");
    connection.url = url;
    if (authUrl) connection.connectionState = "authenticating";
    return connection;
  }

  /** The last failed MCP request for a connection, for logs; never the server's text. */
  httpFailure(row: McpConnection) {
    return this.httpFailures.get(row.id);
  }

  async connect(row: McpConnection) {
    this.httpFailures.delete(row.id);
    await this.register(row);
    const result = await this.manager.connectAndDiscover(row.sdk_server_id);
    if (result.state === "ready") await this.cache(row);
    return result;
  }

  /**
   * Lists the server's tools again and replaces the cached rows. Returns false, keeping the old
   * rows and their discovery time, when the server can't be reached or the list fails.
   */
  async refresh(row: McpConnection) {
    if (this.manager.mcpConnections[row.sdk_server_id]?.connectionState !== "ready") {
      // Connecting discovers and caches the tools.
      return (await this.ready(row)).state === "ready";
    }
    const result = await this.manager.discoverIfConnected(row.sdk_server_id);
    if (!result?.success || result.state !== "ready") return false;
    await this.cache(row);
    return true;
  }

  private authProvider(row: McpConnection) {
    const provider = this.manager.mcpConnections[row.sdk_server_id]?.options.transport.authProvider;
    return provider instanceof EncryptedMcpOAuthProvider ? provider : undefined;
  }

  async hasOAuthGrant(row: McpConnection) {
    return Boolean(await this.authProvider(row)?.tokens());
  }

  async close(row: McpConnection) {
    if (this.manager.mcpConnections[row.sdk_server_id]) {
      await this.manager.closeConnection(row.sdk_server_id);
    }
  }

  async remove(row: McpConnection) {
    // The SDK never knew a REST API.
    if (row.api) return;
    await this.manager.removeServer(row.sdk_server_id);
  }

  /** Finishes a sign-in. A refusal carries a short code, never the provider's message. */
  async callback(row: McpConnection, request: Request) {
    await this.register(row, true);
    if (!this.manager.isCallbackRequest(request))
      return { authorized: false, code: "not_callback" };
    const result = await this.manager.handleCallbackRequest(request);
    return result.authSuccess
      ? { authorized: true }
      : { authorized: false, code: authErrorCode(result.authError) };
  }

  async ready(row: McpConnection) {
    const connection = this.manager.mcpConnections[row.sdk_server_id];
    return connection?.connectionState === "ready" ? { state: "ready" } : this.connect(row);
  }

  needsAuth(row: McpConnection, error?: unknown) {
    const connection = this.manager.mcpConnections[row.sdk_server_id];
    return (
      error instanceof BearerRejected ||
      error instanceof MCPAuthorizationRequiredError ||
      (error instanceof Error && error.name === "UnauthorizedError") ||
      connection?.connectionState === "authenticating" ||
      connection?.accessRefused === true ||
      (row.auth === "bearer" && connection?.connectionError?.includes(keyRejected) === true)
    );
  }

  registrationRefused(row: McpConnection) {
    const error = this.manager.mcpConnections[row.sdk_server_id]?.connectionError ?? "";
    // The pinned SDK records a failure message instead of exposing the original error here.
    return (
      error.includes("does not support dynamic client registration") ||
      /Dynamic Client Registration rejected \(HTTP 4\d\d\)/.test(error)
    );
  }

  /** Caches the server's tool list. Policy is decided on read, in `WorkspaceMcp.toolsFor`. */
  private async cache(row: McpConnection) {
    const tools = this.manager.mcpConnections[row.sdk_server_id]?.tools ?? [];
    const readOnly = row.preset ? mcpPresets[row.preset].readOnly : undefined;
    const limit = 500;
    // Keep curated reads available even when a server publishes thousands of operations.
    const ordered =
      readOnly && tools.length > limit
        ? tools.toSorted((a, b) => Number(readOnly.has(b.name)) - Number(readOnly.has(a.name)))
        : tools;
    const unique = new Set<string>();
    const entries = ordered
      .slice(0, limit)
      .flatMap(({ name, description, inputSchema, annotations }) => {
        if (!name || name.length > 128 || unique.has(name)) return [];
        unique.add(name);
        const schema = mcpInputSchema.safeParse(inputSchema);
        const hints = toolAnnotations.safeParse(annotations ?? {});
        const input = schema.success ? JSON.stringify(schema.data) : "";
        const tool = {
          name,
          description: truncateUtf8(description ?? "", 600),
          input_schema: encoder.encode(input).byteLength <= schemaLimit ? input : "",
          // Annotations that don't parse make the tool Ask, never Auto.
          annotations: JSON.stringify(hints.success ? hints.data : { destructiveHint: true }),
        };
        return [[name, tool] satisfies [string, McpToolRow]];
      });
    await this.store.replaceTools(row.id, new Map(entries));
  }

  async call(
    row: McpConnection,
    name: string,
    args: McpArguments,
    timeout: number,
  ): Promise<McpToolResult> {
    checkOutboundUrl(row.url, { allowPrivate: this.allowPrivate });
    const ms = Math.min(requestTimeout, timeout);
    if (ms <= 0) return refused("timeout", "The MCP task ran out of time.");
    const result = await this.manager.callTool(
      {
        serverId: row.sdk_server_id,
        name: `${row.sdk_server_id}.${name}`,
        arguments: args,
      },
      { timeout: ms, signal: AbortSignal.timeout(ms) },
    );
    if (result.isError) return refused("tool_failed", "The MCP server reported a tool error.");

    const provider = this.authProvider(row);
    const [tokens, info] = await Promise.all([provider?.tokens(), provider?.clientInformation()]);
    const secrets = [
      tokens?.access_token,
      tokens?.refresh_token,
      tokens?.id_token,
      info?.client_secret,
    ];
    let output = "";
    for (const part of result.content) {
      let text = part.type === "text" ? part.text : "[Non-text content omitted]";
      for (const secret of secrets)
        if (secret) text = text.replaceAll(secret, "[Credential omitted]");
      output = truncateUtf8(
        output ? `${output}\n${text.slice(0, mcpResultLimit + 1)}` : text,
        mcpResultLimit,
      );
      if (encoder.encode(output).byteLength >= mcpResultLimit - 3) break;
    }
    return { ok: true, text: output };
  }
}
