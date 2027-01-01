import { z } from "zod";
import { apiLimits } from "./contracts.js";
import type { ApiResult, ApiTask } from "./contracts.js";
import { errorBody, errorResponse, readJson, waitForTask } from "./http.js";
import type { CallApi } from "./http.js";

/** Carl as an MCP server over Streamable HTTP, without sessions. Every reply is plain JSON. */
const current = "2026-07-28";
/** Versions that open with `initialize`, newest first. */
const older = ["2025-11-25", "2025-06-18", "2025-03-26"];
const supported = [current, ...older];

const serverInfo = { name: "carl", title: "Carl", version: "1.0.0" };
const instructions =
  "Carl is the user's coworker in Slack. He works with the tools connected to their workspace. Anything that changes another system waits for their approval in Slack.";
const askWaitMs = 45_000;

const taskIdInput = z.strictObject({ task_id: z.string() });
const inputs = {
  ask_carl: z.strictObject({ request: z.string().trim().min(1).max(apiLimits.promptCharacters) }),
  check_task: taskIdInput,
  stop_task: taskIdInput,
};
const toolName = z.enum(["ask_carl", "check_task", "stop_task"]);
const descriptions: Record<keyof typeof inputs, string> = {
  ask_carl:
    "Ask Carl to do a task or answer a question. Returns his answer, or a task ID to check when it takes longer. Each request stands alone, so include the context he needs.",
  check_task: "Get the state and answer of a task that ask_carl started.",
  stop_task: "Stop a task that ask_carl started.",
};
const tools = toolName.options.map((name) => ({
  name,
  description: descriptions[name],
  inputSchema: z.toJSONSchema(inputs[name], { io: "input" }),
  annotations: {
    readOnlyHint: name === "check_task",
    destructiveHint: false,
    openWorldHint: name === "ask_carl",
  },
}));

const message = z.looseObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .looseObject({ _meta: z.looseObject({}).optional(), protocolVersion: z.unknown().optional() })
    .optional(),
});
const versionKey = "io.modelcontextprotocol/protocolVersion";
const serverInfoKey = "io.modelcontextprotocol/serverInfo";
const requestMeta = z.looseObject({
  [versionKey]: z.string(),
  "io.modelcontextprotocol/clientCapabilities": z.looseObject({}),
});
const toolCall = z.looseObject({ name: toolName, arguments: z.unknown().optional() });
const named = z.looseObject({ name: z.string() });

type Id = string | number | null;

function reply(id: Id, body: object, status = 200) {
  const headers = { "Cache-Control": "no-store" };
  return Response.json({ jsonrpc: "2.0", id, ...body }, { status, headers });
}

function failure(id: Id, status: number, code: number, text: string, data?: object) {
  return reply(id, { error: { code, message: text, ...(data && { data }) } }, status);
}

/** What the current version asks of every request, which has no handshake to rely on. */
function checkCurrent({ id: sent, method, params }: z.output<typeof message>, headers: Headers) {
  const id = sent ?? null;
  const meta = requestMeta.safeParse(params?._meta);
  if (!meta.success) return failure(id, 400, -32602, "The request's _meta is missing or wrong.");
  const name = method === "tools/call" ? named.safeParse(params).data?.name : undefined;
  const expected = [
    ["MCP-Protocol-Version", meta.data[versionKey]],
    ["Mcp-Method", method],
    ...(name === undefined ? [] : [["Mcp-Name", name] as const]),
  ] as const;
  const wrong = expected.find(([header, value]) => headers.get(header) !== value);
  if (wrong) return failure(id, 400, -32020, `The ${wrong[0]} header doesn't match the request.`);
}

function taskText({ id, status, answer, error, slack_url: link }: ApiTask) {
  if (answer !== null) return answer;
  const thread = link ? ` Slack: ${link}` : "";
  if (status === "queued" || status === "running")
    return `Carl is still working. Call check_task with task_id ${id} in a moment.`;
  return `${error?.message ?? status} Task ID: ${id}.${thread}`;
}

/** Carl's answer is a result; anything else a model should read as a failure sets `isError`. */
function toolResult(result: ApiResult) {
  const text =
    result.kind === "task"
      ? taskText(result.task)
      : result.kind === "refused"
        ? errorBody(result).error.message
        : "";
  const failed =
    result.kind !== "task" || ["failed", "limited", "expired"].includes(result.task.status);
  return { content: [{ type: "text", text }], isError: failed };
}

async function runTool(api: CallApi, name: z.output<typeof toolName>, raw: unknown) {
  if (name === "ask_carl") {
    const input = inputs.ask_carl.safeParse(raw);
    if (!input.success) return;
    const started = await api({ action: "start", prompt: input.data.request });
    return started.kind === "task" ? waitForTask(api, started.task.id, askWaitMs) : started;
  }
  const input = inputs[name].safeParse(raw);
  if (!input.success) return;
  const { task_id: id } = input.data;
  return api(
    name === "check_task"
      ? { action: "read", id, waitMs: apiLimits.waitMs }
      : { action: "stop", id },
  );
}

export async function mcpServer(request: Request, api: CallApi) {
  // A web page in a member's browser must not reach this, whatever token it holds.
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== new URL(request.url).origin)
    return failure(null, 403, -32600, "Requests from web pages are not allowed.");
  const body = await readJson(request, message);
  if (body.kind === "refused") return failure(null, 400, -32600, errorBody(body).error.message);
  const { id, method, params } = body.value;
  const version = request.headers.get("mcp-protocol-version");
  const modern = version === current || params?._meta?.[versionKey] !== undefined;
  const requested = params?._meta?.[versionKey] ?? version;
  if (requested !== null && !supported.some((known) => known === requested))
    return failure(id ?? null, 400, -32022, "This protocol version isn't supported.", {
      supported,
      requested,
    });
  const wrong = modern && checkCurrent(body.value, request.headers);
  if (wrong) return wrong;

  const result = (value: object) =>
    reply(id ?? null, {
      result: { resultType: "complete", ...value, _meta: { [serverInfoKey]: serverInfo } },
    });
  if (id !== undefined && method === "tools/call") {
    const call = toolCall.safeParse(params);
    if (!call.success) return failure(id, 200, -32602, "Carl has no such tool.");
    const done = await runTool(api, call.data.name, call.data.arguments);
    if (!done)
      return result({
        content: [{ type: "text", text: "Check the tool's arguments and try again." }],
        isError: true,
      });
    if (done.kind === "refused" && done.code === "invalid_token") return errorResponse(done);
    return result(toolResult(done));
  }

  const allowed = await api({ action: "check" });
  if (allowed.kind === "refused") return errorResponse(allowed);
  // A notification, such as notifications/initialized, needs no answer.
  if (id === undefined) return new Response(null, { status: 202 });
  const fixed = { ttlMs: 3_600_000, cacheScope: "public" };
  switch (method) {
    case "server/discover":
      return result({
        supportedVersions: supported,
        capabilities: { tools: {} },
        instructions,
        ...fixed,
      });
    case "tools/list":
      return result({ tools, ...fixed });
    case "initialize": {
      const asked = params?.protocolVersion;
      const protocolVersion = older.find((known) => known === asked) ?? older[0];
      return result({ protocolVersion, capabilities: { tools: {} }, serverInfo, instructions });
    }
    case "ping":
      return result({});
    default:
      return failure(id, modern ? 404 : 200, -32601, "Carl doesn't support this method.");
  }
}
