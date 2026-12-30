import { asSchema, tool } from "ai";
import type { ModelMessage, ToolSet } from "ai";
import { expect, it } from "vitest";
import { z } from "zod";
import { workspaceId } from "../ids.js";
import type { ModelSpec } from "../model.js";
import { cachedRequest, promptCache, sortedTools, threadSessionId } from "./prompt-cache.js";

const ping = tool({ description: "Ping", inputSchema: z.object({}), execute: () => "ping" });
const pong = tool({ description: "Pong", inputSchema: z.object({}), execute: () => "pong" });
const ref = { workspaceId: workspaceId.parse("workspace-1"), channelId: "C1", threadTs: "1.1" };
const ephemeral = { anthropic: { cacheControl: { type: "ephemeral" } } };

function request(tools: ToolSet, messages: ModelMessage[] = [], spec?: ModelSpec) {
  const cache = promptCache(spec ?? { provider: "anthropic", id: "m" }, "s");
  return cachedRequest(cache, "i", tools, messages);
}

it("sorts tools by name whatever the insertion order", () => {
  const one = request({ pong, ping });
  expect(Object.keys(one.tools)).toEqual(["ping", "pong"]);
  expect(JSON.stringify(one)).toBe(JSON.stringify(request({ ping, pong })));
  expect(Object.keys(sortedTools({ b: pong, a: ping, c: ping }))).toEqual(["a", "b", "c"]);
});

it("marks copies and leaves the caller's tools and messages unchanged", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: "a" },
    { role: "user", content: "b", providerOptions: { other: { kept: true } } },
  ];
  const marked = request({ ping, pong }, messages);
  expect(marked.tools.ping?.providerOptions).toBeUndefined();
  expect(marked.tools.pong?.providerOptions).toEqual(ephemeral);
  expect(pong.providerOptions).toBeUndefined();
  expect(marked.messages.map((message) => message.providerOptions)).toEqual([
    undefined,
    { other: { kept: true }, ...ephemeral },
  ]);
  expect(messages[1]?.providerOptions).toEqual({ other: { kept: true } });
  expect(marked.instructions).toEqual({ role: "system", content: "i", providerOptions: ephemeral });
});

it("places breakpoints only for Anthropic models and a session only for OpenRouter", () => {
  const session = { providerOptions: { openrouter: { session_id: "s" } } };
  expect(promptCache({ provider: "anthropic", id: "claude" }, "s")).toEqual({ breakpoints: true });
  expect(promptCache({ provider: "openrouter", id: "anthropic/claude" }, "s")).toEqual({
    breakpoints: true,
    ...session,
  });
  expect(promptCache({ provider: "openrouter", id: "google/gemma" }, "s")).toEqual({
    breakpoints: false,
    ...session,
  });
  expect(promptCache({ provider: "openai", id: "anthropic/x" }, "s")).toEqual({
    breakpoints: false,
  });
  const plain = request({ ping }, [{ role: "user", content: "a" }], {
    provider: "google",
    id: "g",
  });
  expect(JSON.stringify(plain)).not.toContain("cacheControl");
});

it("derives a stable session ID per thread without the Slack IDs", async () => {
  const session = await threadSessionId(ref);
  expect(session).toMatch(/^carl-[0-9a-f]{32}$/);
  expect(await threadSessionId(ref)).toBe(session);
  expect(await threadSessionId({ ...ref, threadTs: "1.2" })).not.toBe(session);
});

it("sends input schemas without the $schema line and still validates input", async () => {
  const search = tool({
    description: "Search",
    inputSchema: z.object({ query: z.string() }),
    execute: () => "",
  });
  const tools: ToolSet = { search };
  const schema = asSchema(request(tools).tools.search?.inputSchema);
  expect(await schema.jsonSchema).toEqual({
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  });
  expect(await schema.validate?.({ query: 1 })).toMatchObject({ success: false });
  expect(await schema.validate?.({ query: "a" })).toEqual({ success: true, value: { query: "a" } });
});
