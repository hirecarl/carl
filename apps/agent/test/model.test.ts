import { workspaceId } from "@carl/core";
import { DEFAULT_MODEL_ID } from "@carl/metering";
import { generateText, Output, streamText, tool } from "ai";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { openRouterStoppedUsage } from "../src/wiring/openrouter-stopped.js";
import { wireThread } from "../src/wiring/thread.js";

const workspace = workspaceId.parse("team");

it("resolves the default Anthropic model with the Anthropic key", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      type: "message",
      content: [{ type: "text", text: "Hello from Claude" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 3 },
    }),
  );
  const { deps, model } = await wireThread(env, workspace, { modelFetch: fetcher });
  const resolved = await deps.models.resolve(workspace, model);
  expect(DEFAULT_MODEL_ID).toBe("claude-sonnet-5-5");
  expect(resolved.spec).toEqual({ provider: "anthropic", id: DEFAULT_MODEL_ID });
  expect(fetcher).not.toHaveBeenCalled();
  const result = await generateText({ model: resolved.model, prompt: "Hello", maxRetries: 0 });
  expect(result.text).toBe("Hello from Claude");
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, init] = fetcher.mock.calls[0] ?? [];
  expect(url).toBe("https://api.anthropic.com/v1/messages");
  expect(new Headers(init?.headers).get("x-api-key")).toBe("fixture-model-key");
});

it.runIf(env.CARL_MODE === "hosted")(
  "sends the deployment name to an OpenAI-compatible base URL with the OpenAI key",
  async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: "resp_fixture",
        object: "response",
        created_at: 0,
        status: "completed",
        model: "gpt-6.1-sol",
        output: [
          {
            type: "message",
            id: "msg_fixture",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Hello from GPT", annotations: [] }],
          },
        ],
        usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
      }),
    );
    const { deps, model } = await wireThread(
      {
        ...env,
        MODEL_PROVIDER: "openai",
        MODEL_ID: "gpt-6.1-sol",
        ANTHROPIC_API_KEY: "",
        OPENAI_API_KEY: "fixture-openai-key",
        OPENAI_BASE_URL: "https://fixture.openai.azure.com/openai/v1/",
      },
      workspace,
      { modelFetch: fetcher },
    );
    const resolved = await deps.models.resolve(workspace, model);
    expect(resolved.spec).toEqual({ provider: "openai", id: "gpt-6.1-sol" });
    expect(resolved.stoppedUsage).toBeUndefined();
    // gpt-6.1-sol takes function tools only through the Responses API.
    const result = await generateText({
      model: resolved.model,
      prompt: "Hello",
      tools: { ping: tool({ inputSchema: z.object({}), execute: () => "pong" }) },
      maxRetries: 0,
    });
    expect(result.text).toBe("Hello from GPT");
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe("https://fixture.openai.azure.com/openai/v1/responses");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-openai-key");
    expect(JSON.parse(typeof init?.body === "string" ? init.body : "{}")).toMatchObject({
      model: "gpt-6.1-sol",
    });
  },
);

it("sends the full OpenRouter model ID and requests streamed usage with the OpenRouter key", async () => {
  const modelId = "google/gemma-4-31b-it:free";
  const chunks = [
    { choices: [{ delta: { content: "Hello from Gemma" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } },
  ];
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    new Response(
      chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      {
        headers: { "content-type": "text/event-stream", "x-generation-id": "gen-header" },
      },
    ),
  );
  const { deps, model } = await wireThread(
    {
      ...env,
      MODEL_PROVIDER: "openrouter",
      MODEL_ID: modelId,
      ANTHROPIC_API_KEY: "",
      OPENROUTER_API_KEY: "fixture-router-key",
    },
    workspace,
    { modelFetch: fetcher },
  );
  const resolved = await deps.models.resolve(workspace, model);
  expect(resolved.spec).toEqual({ provider: "openrouter", id: modelId });
  expect(fetcher).not.toHaveBeenCalled();
  const result = streamText({ model: resolved.model, prompt: "Hello", maxRetries: 0 });
  await expect(result.text).resolves.toBe("Hello from Gemma");
  await expect(result.usage).resolves.toMatchObject({ inputTokens: 4, outputTokens: 3 });
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, init] = fetcher.mock.calls[0] ?? [];
  expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-router-key");
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
  expect(JSON.parse(init.body)).toMatchObject({
    model: modelId,
    stream_options: { include_usage: true },
  });
  fetcher.mockResolvedValueOnce(routerGeneration("gen-header"));
  await expect(resolved.stoppedUsage?.resolve()).resolves.toMatchObject({
    usage: { inputTokens: 10, outputTokens: 8, inputTokenDetails: { cacheReadTokens: 2 } },
    providerCostUsd: 0.0015,
  });
  expect(fetcher).toHaveBeenLastCalledWith(
    "https://openrouter.ai/api/v1/generation?id=gen-header",
    expect.objectContaining({ headers: { authorization: "Bearer fixture-router-key" } }),
  );
});

it("counts OpenRouter cache writes once on streamed and generated completions", async () => {
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 3,
    total_tokens: 103,
    prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 },
  };
  const chunks = [
    { id: "gen-cache", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] },
    { id: "gen-cache", choices: [], usage },
  ];
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({
        id: "gen-cache",
        choices: [{ message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }],
        usage,
      }),
    );
  const { deps, model } = await wireThread(
    {
      ...env,
      MODEL_PROVIDER: "openrouter",
      MODEL_ID: "anthropic/claude-sonnet-5.5",
      OPENROUTER_API_KEY: "fixture-router-key",
    },
    workspace,
    { modelFetch: fetcher },
  );
  const resolved = await deps.models.resolve(workspace, model);
  const details = { noCacheTokens: 50, cacheReadTokens: 30, cacheWriteTokens: 20 };
  const streamed = streamText({ model: resolved.model, prompt: "Hello", maxRetries: 0 });
  await expect(streamed.usage).resolves.toMatchObject({
    inputTokens: 100,
    inputTokenDetails: details,
  });
  const generated = await generateText({ model: resolved.model, prompt: "Hello", maxRetries: 0 });
  expect(generated.usage).toMatchObject({ inputTokens: 100, inputTokenDetails: details });
});

function routerGeneration(id: string) {
  return Response.json({
    data: {
      id,
      cancelled: true,
      tokens_prompt: 100,
      tokens_completion: 80,
      native_tokens_prompt: 10,
      native_tokens_completion: 8,
      native_tokens_cached: 2,
      total_cost: 0.0015,
    },
  });
}

it.each([true, false])(
  "polls for the generation identified by a raw chunk (available %s)",
  async (available) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(new Response(null, { status: 404 })));
    if (available) {
      fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
      fetcher.mockResolvedValueOnce(routerGeneration("gen-chunk"));
    }
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const { stoppedUsage } = openRouterStoppedUsage(fetcher, "fixture-router-key", sleep);
    stoppedUsage.observe({ id: "gen-chunk" });

    const result = await stoppedUsage.resolve();
    if (available) {
      expect(result).toMatchObject({ usage: { inputTokens: 10, outputTokens: 8 } });
      expect(sleep.mock.calls).toEqual([[1_000]]);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } else {
      expect(result).toEqual({ reference: "gen-chunk" });
      expect(sleep.mock.calls).toEqual([[1_000], [2_000], [4_000], [8_000]]);
      expect(fetcher).toHaveBeenCalledTimes(5);
    }
  },
);

it.each([
  { output: undefined, expected: 7 },
  { output: 4, expected: 7 },
  { output: 12, expected: 12 },
  { output: undefined, expected: undefined },
])(
  "counts an Anthropic assistant turn against cumulative output ($output, expected $expected)",
  async ({ output, expected }) => {
    const answer = "  Partial 🧪 text\n";
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_stopped",
          type: "message",
          role: "assistant",
          model: DEFAULT_MODEL_ID,
          content: [],
          stop_reason: null,
          usage: {
            input_tokens: 9,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 5,
            output_tokens: 1,
          },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
      { type: "content_block_stop", index: 0 },
    ];
    const chunks =
      output === undefined
        ? events
        : [
            ...events,
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: output },
            },
          ];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          chunks
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
      )
      .mockResolvedValueOnce(Response.json({ input_tokens: 5 }))
      .mockResolvedValueOnce(
        expected === undefined
          ? new Response(null, { status: 429 })
          : Response.json({ input_tokens: 12 }),
      );
    const { deps, model } = await wireThread(env, workspace, { modelFetch: fetcher });
    const resolved = await deps.models.resolve(workspace, model);
    const stoppedUsage = resolved.stoppedUsage;
    if (!stoppedUsage) throw new Error("Expected Anthropic usage tracking");
    const result = streamText({
      model: resolved.model,
      prompt: "Hello",
      include: { rawChunks: true },
    });
    for await (const part of result.stream) {
      if (part.type === "raw") stoppedUsage.observe(part.rawValue);
    }
    const usage = await stoppedUsage.resolve();
    if (expected === undefined) expect(usage).toBeUndefined();
    else
      expect(usage).toMatchObject({
        usage: {
          inputTokens: 17,
          inputTokenDetails: { noCacheTokens: 9, cacheReadTokens: 5, cacheWriteTokens: 3 },
          outputTokens: expected,
        },
      });
    const [url, init] = fetcher.mock.calls[2] ?? [];
    expect(url).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    expect(new Headers(init?.headers).get("x-api-key")).toBe("fixture-model-key");
    if (typeof init?.body !== "string") throw new Error("Expected a token count body");
    expect(JSON.parse(init.body)).toEqual({
      model: DEFAULT_MODEL_ID,
      messages: [
        { role: "user", content: "." },
        { role: "assistant", content: answer },
        { role: "user", content: "." },
      ],
    });
  },
);

it("calls Claude on Bedrock's Anthropic Messages API with SigV4 or a Bedrock API key", async () => {
  const modelId = "global.anthropic.claude-opus-5-5";
  const claudeReply = () =>
    Response.json({
      type: "message",
      content: [{ type: "text", text: "Hello from Bedrock" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 3 },
    });
  for (const credentials of [
    { AWS_ACCESS_KEY_ID: "fixture-id", AWS_SECRET_ACCESS_KEY: "fixture-secret" },
    { AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key" },
  ]) {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(claudeReply()));
    const { deps, model } = await wireThread(
      { ...env, MODEL_PROVIDER: "bedrock", MODEL_ID: modelId, ...credentials },
      workspace,
      { modelFetch: fetcher },
    );
    const resolved = await deps.models.resolve(workspace, model);
    expect(resolved.spec).toEqual({ provider: "bedrock", id: modelId });
    const result = await generateText({ model: resolved.model, prompt: "Hello", maxRetries: 0 });
    expect(result.text).toBe("Hello from Bedrock");
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com/model/${modelId}/invoke`);
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    if ("AWS_BEARER_TOKEN_BEDROCK" in credentials) {
      expect(authorization).toBe("Bearer fixture-bedrock-key");
    } else {
      expect(authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=fixture-id\//);
    }
    if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
    expect(JSON.parse(init.body)).toMatchObject({ anthropic_version: "bedrock-2023-05-31" });
  }
});

it.each([
  ["anthropic", "claude-opus-5-6"],
  ["anthropic", "claude-sonnet-5-6"],
  ["bedrock", "global.anthropic.claude-opus-5-6"],
  ["bedrock", "global.anthropic.claude-sonnet-5-6"],
] as const)(
  "uses native structured output and prefix mismatch recovery for %s %s",
  async (provider, id) => {
    const answer = { reply: "Hello" };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        type: "message",
        content: [{ type: "text", text: JSON.stringify(answer) }],
        stop_reason: "end_turn",
        usage: { input_tokens: 4, output_tokens: 3 },
      }),
    );
    const { deps, model } = await wireThread(
      {
        ...env,
        MODEL_PROVIDER: provider,
        MODEL_ID: id,
        AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
      },
      workspace,
      { modelFetch: fetcher },
    );
    const resolved = await deps.models.resolve(workspace, model);
    expect(resolved.spec).toEqual({ provider, id });
    const output = Output.object({ schema: z.object({ reply: z.string() }) });
    const maxOutputTokens = 9_000;
    const result = await generateText({
      model: resolved.model,
      prompt: "Hello",
      output,
      maxOutputTokens,
      maxRetries: 0,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    const [, init] = fetcher.mock.calls[0] ?? [];
    if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
    const body: unknown = JSON.parse(init.body);
    expect(body).toMatchObject({
      max_tokens: maxOutputTokens,
      output_config: { format: { type: "json_schema" } },
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    });
    expect(body).not.toHaveProperty("tool_choice");
    const beta = "thinking-binding-controls-2026-08-01";
    if (provider === "bedrock") {
      expect(body).toHaveProperty("anthropic_beta", expect.arrayContaining([beta]));
    } else {
      expect(new Headers(init.headers).get("anthropic-beta")).toContain(beta);
    }
    expect(result.output).toEqual(answer);
  },
);

it("calls Gemini on the Gemini API with the Google key", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "Hello from Gemini" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
    }),
  );
  const { deps, model } = await wireThread(
    {
      ...env,
      MODEL_PROVIDER: "google",
      MODEL_ID: "gemini-4-carbon",
      GOOGLE_GENERATIVE_AI_API_KEY: "fixture-google-key",
    },
    workspace,
    { modelFetch: fetcher },
  );
  const resolved = await deps.models.resolve(workspace, model);
  expect(resolved.spec).toEqual({ provider: "google", id: "gemini-4-carbon" });
  const result = await generateText({ model: resolved.model, prompt: "Hello", maxRetries: 0 });
  expect(result.text).toBe("Hello from Gemini");
  const [url, init] = fetcher.mock.calls[0] ?? [];
  expect(url).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent",
  );
  expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("fixture-google-key");
});

it.runIf(env.CARL_MODE === "hosted")("never resolves an OpenRouter model when hosted", async () => {
  const { deps } = await wireThread(
    { ...env, OPENROUTER_API_KEY: "fixture-router-key" },
    workspace,
  );
  await expect(
    deps.models.resolve(workspace, { provider: "openrouter", id: "anthropic/claude-opus-5.5" }),
  ).rejects.toThrow("OPENROUTER_API_KEY");
});
