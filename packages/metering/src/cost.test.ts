import { ModelPriceUnavailableError, ValidationError, microUsd } from "@carl/core";
import type { ModelSpec, PriceQuote } from "@carl/core";
import { expect, it } from "vitest";
import { actualModelCost, applyFee, maxModelCost, sandboxMaxCost } from "./cost.js";
import { DEFAULT_MODEL_ID, PRICED_MODELS, modelPrice, quoteModelCost } from "./prices.js";
import { quoteBrowserCost, quoteSandboxCost } from "./prices.js";

const sonnet = { provider: "anthropic", id: DEFAULT_MODEL_ID } as const;
const haiku = { ...sonnet, id: "claude-haiku-5-5" };
const sonnetPrice = modelPrice(sonnet);
const usage = {
  inputTokens: 10,
  outputTokens: 3,
  inputTokenDetails: { noCacheTokens: 4, cacheReadTokens: 4, cacheWriteTokens: 2 },
  outputTokenDetails: { textTokens: 3, reasoningTokens: undefined },
  totalTokens: 13,
} satisfies Extract<Parameters<PriceQuote>[1], { usage: object }>["usage"];

it("lists every priced model once and marks free models", () => {
  for (const { spec } of PRICED_MODELS) expect(() => modelPrice(spec)).not.toThrow();
  const keys = PRICED_MODELS.map(({ spec }) => `${spec.provider}:${spec.id}`);
  expect(new Set(keys).size).toBe(keys.length);
  expect(PRICED_MODELS).toContainEqual({ spec: sonnet, free: false });
  expect(PRICED_MODELS).toContainEqual({
    spec: { provider: "openrouter", id: "google/gemma-4-31b-it:free" },
    free: true,
  });
});

it("quotes capped output and the most expensive input rate", () => {
  expect(maxModelCost(sonnetPrice, 11, 12)).toBe(164);
  expect(quoteModelCost(sonnet, { inputTokensEstimate: 11, maxOutputTokens: 12 })).toBe(164);
  expect(modelPrice({ ...sonnet, id: "claude-opus-5-5" }).output).toBe(20_000_000);
  expect(modelPrice({ ...sonnet, id: "claude-fable-5-2" })).toEqual({
    input: 8_000_000,
    cacheWrite: 10_000_000,
    cacheWrite1h: 16_000_000,
    cacheRead: 200_000,
    output: 40_000_000,
  });
  expect(() => modelPrice({ ...sonnet, id: "missing" })).toThrow(ModelPriceUnavailableError);
});

it.each([
  ["anthropic", "claude-opus-5-6", [4, 5, 8, 0.2, 20]],
  ["anthropic", "claude-sonnet-5-6", [2, 2.5, 4, 0.1, 10]],
  ["bedrock", "global.anthropic.claude-opus-5-6", [4, 5, 8, 0.2, 20]],
  ["bedrock", "global.anthropic.claude-sonnet-5-6", [2, 2.5, 4, 0.1, 10]],
] as const)("prices %s %s at global rates across the full context window", (provider, id, usd) => {
  const [input, cacheWrite, cacheWrite1h, cacheRead, output] = usd.map((rate) => rate * 1e6);
  expect(modelPrice({ provider, id })).toStrictEqual({
    input,
    cacheWrite,
    cacheWrite1h,
    cacheRead,
    output,
  });
});

it.each([
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
])("prices every token class at zero for %s", (id) => {
  const spec: ModelSpec = { provider: "openrouter", id };
  expect(modelPrice(spec)).toEqual({
    input: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    cacheRead: 0,
    output: 0,
  });
  expect(quoteModelCost(spec, { inputTokensEstimate: 100, maxOutputTokens: 50 })).toBe(0);
  expect(quoteModelCost(spec, { usage })).toBe(0);
});

const openRouterAnthropic = [
  ["anthropic/claude-opus-5.5", [4, 5, 8, 0.2, 20]],
  ["anthropic/claude-sonnet-5.5", [2, 2.5, 4, 0.1, 10]],
  ["anthropic/claude-haiku-5.5", [0.1, 0.125, 0.2, 0.01, 0.5]],
  ["anthropic/claude-fable-5.2", [8, 10, 16, 0.2, 40]],
] as const;

it.each(openRouterAnthropic)("prices OpenRouter route %s like Anthropic direct", (id, usd) => {
  const [input, cacheWrite, cacheWrite1h, cacheRead, output] = usd.map((rate) => rate * 1e6);
  const price = modelPrice({ provider: "openrouter", id });
  expect(price).toMatchObject({ input, cacheWrite, cacheWrite1h, cacheRead, output });
  const direct = id.replace("anthropic/", "").replace(".", "-");
  expect(price).toEqual(modelPrice({ provider: "anthropic", id: direct }));
});

it("keeps the OpenRouter Haiku long-context tier", () => {
  expect(
    modelPrice({ provider: "openrouter", id: "anthropic/claude-haiku-5.5" }).longContext,
  ).toEqual({ above: 100_000, rates: modelPrice(haiku).longContext?.rates });
});

it.each(openRouterAnthropic)("reserves at least any cache split costs for %s", (id) => {
  const spec: ModelSpec = { provider: "openrouter", id };
  for (const total of [1, 999, 100_000, 100_001, 250_000]) {
    const reserved = quoteModelCost(spec, { inputTokensEstimate: total, maxOutputTokens: 7 });
    const step = Math.max(1, Math.floor(total / 4));
    for (let reads = 0; reads <= total; reads += step) {
      for (let writes = 0; reads + writes <= total; writes += step) {
        const split = {
          noCacheTokens: total - reads - writes,
          cacheReadTokens: reads,
          cacheWriteTokens: writes,
        };
        const actual = { ...usage, inputTokens: total, outputTokens: 7, inputTokenDetails: split };
        expect(reserved).toBeGreaterThanOrEqual(quoteModelCost(spec, { usage: actual }));
        expect(reserved).toBeGreaterThanOrEqual(actualModelCost(modelPrice(spec), actual, "1h"));
      }
    }
  }
});

it.each(["google/gemma-4-31b-it", "google/gemma-4-unknown:free"])(
  "rejects OpenRouter model %s without an exact price",
  (id) => {
    const spec: ModelSpec = { provider: "openrouter", id };
    expect(() => quoteModelCost(spec, { inputTokensEstimate: 100, maxOutputTokens: 50 })).toThrow(
      ModelPriceUnavailableError,
    );
  },
);

it("charges each input class once and rounds up", () => {
  expect(actualModelCost(sonnetPrice, usage)).toBe(44);
  expect(actualModelCost(sonnetPrice, usage, "1h")).toBe(47);
  expect(quoteModelCost(sonnet, { usage })).toBe(44);
  const noCache = { noCacheTokens: 10, cacheReadTokens: undefined, cacheWriteTokens: undefined };
  expect(actualModelCost(sonnetPrice, { ...usage, inputTokenDetails: noCache })).toBe(50);
  expect(
    actualModelCost(sonnetPrice, {
      ...usage,
      inputTokenDetails: { ...usage.inputTokenDetails, noCacheTokens: undefined },
    }),
  ).toBe(44);
  expect(() => actualModelCost(sonnetPrice, { ...usage, inputTokens: undefined })).toThrow(
    ValidationError,
  );
  expect(() => actualModelCost(sonnetPrice, { ...usage, outputTokens: undefined })).toThrow(
    ValidationError,
  );
  expect(() => actualModelCost(sonnetPrice, { ...usage, inputTokens: 2 })).toThrow(ValidationError);
});

it("applies the long-context tier only above 100,000 input tokens", () => {
  const price = modelPrice(haiku);
  expect(maxModelCost(price, 100_000, 1)).toBe(20_001);
  expect(maxModelCost(price, 100_001, 1)).toBe(100_004);
  const cached = { noCacheTokens: 1, cacheReadTokens: 99_999, cacheWriteTokens: 0 };
  expect(
    actualModelCost(price, { ...usage, inputTokens: 100_000, inputTokenDetails: cached }),
  ).toBe(1_002);
  expect(
    actualModelCost(price, {
      ...usage,
      inputTokens: 100_001,
      inputTokenDetails: { ...cached, cacheWriteTokens: 1 },
    }),
  ).toBe(5_009);
});

it("uses exact sandbox rates and rounds percentage fees up", () => {
  expect(sandboxMaxCost("standard-1", 100)).toBe(2_056);
  expect(sandboxMaxCost("lite", 0)).toBe(0);
  expect(applyFee(microUsd(123), 1_000)).toBe(13);
  expect(applyFee(microUsd(123), 0)).toBe(0);
  expect(() => sandboxMaxCost("basic", -1)).toThrow(ValidationError);
  expect(() => maxModelCost(sonnetPrice, 2.5, 1)).toThrow(ValidationError);
});

it("quotes the standard-1 pilot reservation and rounds elapsed usage up to micro-USD", () => {
  expect(quoteSandboxCost(720)).toBe(14_804);
  expect(quoteSandboxCost(1)).toBe(21);
  expect(quoteSandboxCost(0)).toBe(0);
});

it("quotes cloud browser time at nine cents an hour, by started second", () => {
  expect(quoteBrowserCost(3_600)).toBe(90_000);
  expect(quoteBrowserCost(0.2)).toBe(25);
  expect(quoteBrowserCost(0)).toBe(0);
});
