import { z } from "zod";
import { agentLogger, errorCode } from "../wiring/config.js";
import type { ApiRefusal, ApiTaskResult } from "./contracts.js";
import { errorBody, errorResponse, readJson, refuse, waitForTask } from "./http.js";
import type { CallApi } from "./http.js";

/** The longest one request stays open. Its task goes on afterwards. */
const maxWaitMs = 5 * 60_000;

export const model = { id: "carl", object: "model", created: 1_798_761_600, owned_by: "carl" };
export const models = { object: "list", data: [model] };

/** Accepted only with the value that changes nothing, as some clients always send it. */
const defaults: Readonly<Record<string, unknown>> = {
  frequency_penalty: 0,
  logprobs: false,
  n: 1,
  presence_penalty: 0,
  response_format: { type: "text" },
  store: false,
  temperature: 1,
  tools: [],
  top_p: 1,
};
/** Labels for the caller's own records. They never change an answer, so Carl ignores them. */
const labels = new Set(["metadata", "prompt_cache_key", "safety_identifier", "user"]);

const textPart = z.object({ type: z.literal("text"), text: z.string() });
const completion = z.looseObject({
  model: z.string(),
  messages: z
    .array(
      z.looseObject({
        role: z.enum(["system", "developer", "user", "assistant"]),
        content: z.union([
          z.string(),
          z.array(textPart).transform((parts) => parts.map(({ text }) => text).join("\n")),
        ]),
      }),
    )
    .min(1),
  stream: z.boolean().nullish(),
  stream_options: z.looseObject({ include_usage: z.boolean().nullish() }).nullish(),
});
type Completion = z.output<typeof completion>;
const known = new Set(Object.keys(completion.shape));

function unsupported(body: Completion) {
  return Object.entries(body).find(
    ([key, value]) =>
      !known.has(key) &&
      !labels.has(key) &&
      value !== null &&
      JSON.stringify(value) !== JSON.stringify(defaults[key]),
  )?.[0];
}

/** Every request stands alone, so the whole conversation becomes one request to Carl. */
function requestText(messages: Completion["messages"]) {
  const [first, ...rest] = messages;
  if (first?.role === "user" && !rest.length) return first.content;
  return [
    "Answer the last message of this conversation, which another app sent.",
    ...messages.map(({ role, content }) => `[${role}]\n${content}`),
  ].join("\n\n");
}

const withTask = (refusal: ApiRefusal, id: string): ApiRefusal => ({
  ...refusal,
  message: `${errorBody(refusal).error.message} Task ID: ${id}`,
});

/** Waits for a started task. Any failure from here on must not make a client start it again. */
async function answer(api: CallApi, id: string, onWait?: () => void) {
  try {
    const result = await waitForTask(api, id, maxWaitMs, onWait);
    if (result.kind === "refused") return withTask(result, id);
    if (result.kind === "task" && result.task.answer !== null) return result;
    const error = result.kind === "task" ? result.task.error : null;
    return withTask(error ? { kind: "refused", ...error } : refuse("timeout"), id);
  } catch (error) {
    agentLogger().error("api.wait.failed", { taskId: id, code: errorCode(error) });
    return withTask(refuse("unavailable"), id);
  }
}

function usage({ usage: tokens = { input: 0, output: 0 } }: ApiTaskResult) {
  return {
    prompt_tokens: tokens.input,
    completion_tokens: tokens.output,
    total_tokens: tokens.input + tokens.output,
  };
}

function stream(api: CallApi, head: { id: string; created: number }, includeUsage: boolean) {
  const encoder = new TextEncoder();
  let open = true;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (text: string) => {
        if (open) controller.enqueue(encoder.encode(`${text}\n\n`));
      };
      const send = (data: object) => {
        write(`data: ${JSON.stringify(data)}`);
      };
      const chunk = (choices: object[], more = {}) => {
        const object = "chat.completion.chunk";
        send({ ...head, object, model: model.id, choices, ...more });
      };
      const noUsage = includeUsage ? { usage: null } : {};
      const delta = (content: object, finish: "stop" | null = null) => {
        chunk([{ index: 0, delta: content, logprobs: null, finish_reason: finish }], noUsage);
      };
      delta({ role: "assistant", content: "", refusal: null });
      const result = await answer(api, head.id, () => {
        write(": Carl is working");
      });
      if (result.kind === "refused") send(errorBody(result));
      else {
        delta({ content: result.task.answer });
        delta({}, "stop");
        if (includeUsage) chunk([], { usage: usage(result) });
        write("data: [DONE]");
      }
      if (open) controller.close();
    },
    cancel() {
      open = false;
    },
  });
}

/** `POST /v1/chat/completions`, as OpenAI's clients send it. */
export async function chatCompletions(request: Request, api: CallApi) {
  const parsed = await readJson(request, completion);
  if (parsed.kind === "refused") return errorResponse(parsed);
  const body = parsed.value;
  if (body.model !== model.id) return errorResponse(refuse("model_not_found", "model"));
  const option = unsupported(body);
  if (option !== undefined) return errorResponse(refuse("unsupported_parameter", option));
  const started = await api({
    action: "start",
    prompt: requestText(body.messages),
    idempotencyKey: request.headers.get("idempotency-key") ?? undefined,
  });
  if (started.kind !== "task")
    return errorResponse(started.kind === "ok" ? refuse("unavailable") : started);
  const { id, created_at: createdAt } = started.task;
  const head = { id, created: Math.floor(Date.parse(createdAt) / 1_000) };
  if (body.stream) {
    return new Response(stream(api, head, body.stream_options?.include_usage === true), {
      headers: { "Cache-Control": "no-store", "Content-Type": "text/event-stream" },
    });
  }
  const result = await answer(api, id);
  if (result.kind === "refused") return errorResponse(result, { retry: false });
  const message = { role: "assistant", content: result.task.answer, refusal: null };
  return Response.json(
    {
      ...head,
      object: "chat.completion",
      model: model.id,
      choices: [{ index: 0, message, logprobs: null, finish_reason: "stop" }],
      usage: usage(result),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
