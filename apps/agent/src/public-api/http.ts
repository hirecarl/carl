import { getAgentByName } from "agents";
import type { z } from "zod";
import { installed } from "../mcp/routes.js";
import { readBody } from "../request-body.js";
import { agentConfig, agentLogger } from "../wiring/config.js";
import { apiErrors, apiLimits, isUnfinished, tokenWorkspace } from "./contracts.js";
import type { ApiCall, ApiErrorCode, ApiRefusal, ApiResult } from "./contracts.js";

/** What every front door gets: one function that runs a call as the token's member. */
export type CallApi = (call: ApiCall) => Promise<ApiResult>;

export const refuse = (code: ApiErrorCode, param?: string): ApiRefusal => ({
  kind: "refused",
  code,
  ...(param !== undefined && { param }),
});

const isJson = /^application\/json\s*(?:;|$)/i;

export function callApi(env: Env, request: Request): CallApi {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  const workspaceId = tokenWorkspace(token);
  return async (call) => {
    const config = agentConfig(env);
    // Don't start a Durable Object for a workspace Carl isn't installed in.
    if (!workspaceId || !(await installed(env, config, workspaceId)))
      return refuse("invalid_token");
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
    const result = await workspace.apiRequest({ token, call });
    if (result.kind === "refused") {
      const { action } = call;
      const { code } = result;
      agentLogger(config.LOG_LEVEL).info("api.request.refused", { workspaceId, action, code });
    }
    return result;
  };
}

/** The body as the schema's output. A refusal names the field that is wrong, never its value. */
export async function readJson<Output>(
  request: Request,
  schema: z.ZodType<Output>,
): Promise<ApiRefusal | { readonly kind: "body"; readonly value: Output }> {
  if (!isJson.test(request.headers.get("content-type") ?? ""))
    return refuse("unsupported_media_type");
  const body = await readBody(request, apiLimits.bodyBytes);
  if (!body) return refuse("payload_too_large");
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return { ...refuse("invalid_request"), message: "The body is not valid JSON." };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { kind: "body", value: parsed.data };
  const [issue] = parsed.error.issues;
  const field = issue?.code === "unrecognized_keys" ? issue.keys[0] : issue?.path[0];
  return refuse("invalid_request", field === undefined ? undefined : String(field));
}

function errorType(status: number) {
  if (status === 401) return "authentication_error";
  if (status === 429) return "rate_limit_error";
  return status < 500 ? "invalid_request_error" : "api_error";
}

/** The one error shape of `/v1`, which is also OpenAI's. */
export function errorBody({ code, message, param }: ApiRefusal) {
  const [status, text] = apiErrors[code];
  return {
    error: { code, message: message ?? text, type: errorType(status), param: param ?? null },
  };
}

/** `retry: false` tells OpenAI's clients not to send a request again that would start new work. */
export function errorResponse(refusal: ApiRefusal, { retry = true } = {}) {
  const [status] = apiErrors[refusal.code];
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (status === 401) headers.set("WWW-Authenticate", "Bearer");
  if (refusal.retryAfterSeconds !== undefined)
    headers.set("Retry-After", String(refusal.retryAfterSeconds));
  if (!retry || status === 409) headers.set("x-should-retry", "false");
  return Response.json(errorBody(refusal), { status, headers });
}

/** Waits until the task ends or needs approval, for at most `forMs`. */
export async function waitForTask(api: CallApi, id: string, forMs: number, onWait?: () => void) {
  const deadline = Date.now() + forMs;
  for (;;) {
    const waitMs = Math.max(0, Math.min(apiLimits.waitMs, deadline - Date.now()));
    const result = await api({ action: "read", id, waitMs });
    if (result.kind !== "task" || !isUnfinished(result.task) || Date.now() >= deadline)
      return result;
    onWait?.();
  }
}
