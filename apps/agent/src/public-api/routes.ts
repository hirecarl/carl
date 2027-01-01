import { Hono } from "hono";
import { z } from "zod";
import { sameHost } from "../mcp/routes.js";
import { agentConfig, agentLogger, errorCode } from "../wiring/config.js";
import { chatCompletions, models, model } from "./chat-completions.js";
import type { ApiResult } from "./contracts.js";
import { callApi, errorResponse, readJson, refuse } from "./http.js";
import { mcpServer } from "./mcp-server.js";

const noStore = { "Cache-Control": "no-store" };
const startBody = z.strictObject({ request: z.string() });
const waitSeconds = z.coerce.number().int().min(0).max(25).default(0);

function taskResponse(result: ApiResult, status = 200) {
  if (result.kind === "task") return Response.json(result.task, { status, headers: noStore });
  return errorResponse(result.kind === "ok" ? refuse("not_found") : result);
}

/** The public API (ADR 0055), mounted at `/v1`. Hosted only. */
export const publicApi = new Hono<{ Bindings: Env }>();

publicApi.onError((error) => {
  agentLogger().error("api.request.failed", { code: errorCode(error) });
  return errorResponse(refuse("unavailable"));
});

publicApi.use(async (context, next) => {
  const { CARL_MODE, agentUrl } = agentConfig(context.env);
  if (CARL_MODE !== "hosted" || !agentUrl || !sameHost(context.req.url, agentUrl))
    return errorResponse(refuse("not_found"));
  await next();
});

publicApi.post("/tasks", async ({ env, req }) => {
  const body = await readJson(req.raw, startBody);
  if (body.kind === "refused") return errorResponse(body);
  const result = await callApi(
    env,
    req.raw,
  )({
    action: "start",
    prompt: body.value.request,
    idempotencyKey: req.header("idempotency-key"),
  });
  return taskResponse(result, 202);
});

publicApi.get("/tasks/:id", async ({ env, req }) => {
  const wait = waitSeconds.safeParse(req.query("wait"));
  if (!wait.success) return errorResponse(refuse("invalid_request", "wait"));
  const id = req.param("id");
  return taskResponse(
    await callApi(env, req.raw)({ action: "read", id, waitMs: wait.data * 1_000 }),
  );
});

publicApi.post("/tasks/:id/stop", async ({ env, req }) =>
  taskResponse(await callApi(env, req.raw)({ action: "stop", id: req.param("id") })),
);

for (const [path, list] of [
  ["/models", models],
  [`/models/${model.id}`, model],
] as const) {
  publicApi.get(path, async ({ env, req }) => {
    const allowed = await callApi(env, req.raw)({ action: "check" });
    return allowed.kind === "refused"
      ? errorResponse(allowed)
      : Response.json(list, { headers: noStore });
  });
}

publicApi.post("/chat/completions", ({ env, req }) =>
  chatCompletions(req.raw, callApi(env, req.raw)),
);

publicApi.post("/mcp", ({ env, req }) => mcpServer(req.raw, callApi(env, req.raw)));
// Carl has no sessions and sends nothing on his own, so there is no stream to open or close.
publicApi.all("/mcp", () => new Response(null, { status: 405, headers: { Allow: "POST" } }));

publicApi.all("*", () => errorResponse(refuse("not_found")));
