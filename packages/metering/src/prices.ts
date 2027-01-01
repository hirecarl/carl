import { ModelPriceUnavailableError, microUsd } from "@carl/core";
import type { ModelSpec, PriceQuote } from "@carl/core";
import { actualModelCost, maxModelCost, sandboxMaxCost } from "./cost.js";
import type { ModelPrice, TokenRates } from "./cost.js";

export const PRICE_TABLE_VERSION = "2026-12-29.1";
export const DEFAULT_MODEL_ID = "claude-sonnet-5-5";

function rates(
  input: number,
  cacheWrite: number,
  cacheWrite1h: number,
  cacheRead: number,
  output: number,
): TokenRates {
  return {
    input: microUsd(input),
    output: microUsd(output),
    cacheWrite: microUsd(cacheWrite),
    cacheWrite1h: microUsd(cacheWrite1h),
    cacheRead: microUsd(cacheRead),
  };
}

const free = rates(0, 0, 0, 0, 0);

const anthropic = (id: string): ModelSpec => ({ provider: "anthropic", id });
const openrouter = (id: string): ModelSpec => ({ provider: "openrouter", id });
const openai = (id: string): ModelSpec => ({ provider: "openai", id });
const bedrock = (id: string): ModelSpec => ({ provider: "bedrock", id });
const google = (id: string): ModelSpec => ({ provider: "google", id });

// source: https://developers.openai.com/api/docs/pricing (standard tier, short context up
// to 272K input tokens), verified 2026-12-08: $2 input, $0.10 cached input, $10 output per
// million tokens. OpenAI has no cache-write premium.
const gpt61Sol = rates(2_000_000, 2_000_000, 2_000_000, 100_000, 10_000_000);

// source: https://platform.claude.com/docs/en/about-claude/pricing
// Standard global inference, verified 2026-12-28.
const opus = rates(4_000_000, 5_000_000, 8_000_000, 200_000, 20_000_000);
const sonnet = rates(2_000_000, 2_500_000, 4_000_000, 100_000, 10_000_000);
const haiku: ModelPrice = {
  ...rates(100_000, 125_000, 200_000, 10_000, 500_000),
  longContext: { above: 100_000, rates: rates(500_000, 625_000, 1_000_000, 50_000, 2_500_000) },
};
const fable = rates(8_000_000, 10_000_000, 16_000_000, 200_000, 40_000_000);

// source: https://aistudio.google.com/docs/pricing (Gemini API, paid Standard tier), verified
// 2026-12-08. Gemini caches implicitly: a cache write costs the input price, a read is listed as
// "context caching". No prompt-length tiers are listed for these models.
const geminiCarbon = rates(4_000_000, 4_000_000, 4_000_000, 200_000, 20_000_000);
const geminiHydrogen = rates(1_500_000, 1_500_000, 1_500_000, 75_000, 7_500_000);

const priced: readonly (readonly [ModelSpec, ModelPrice])[] = [
  [anthropic("claude-opus-5-5"), opus],
  [anthropic("claude-opus-5-6"), opus],
  [anthropic(DEFAULT_MODEL_ID), sonnet],
  [anthropic("claude-sonnet-5-6"), sonnet],
  [anthropic("claude-haiku-5-5"), haiku],
  [anthropic("claude-fable-5-2"), fable],
  // source: https://aws.amazon.com/bedrock/pricing/ (Anthropic, Standard tier, Global cross-Region
  // inference), verified 2026-12-28 in the AWS Price List API
  // (https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-east-1/index.json).
  // Global rates equal Anthropic's list prices. Geo (us., eu.) and in-Region IDs cost 10% more,
  // so only global inference profiles are priced.
  [bedrock("global.anthropic.claude-opus-5-5"), opus],
  [bedrock("global.anthropic.claude-opus-5-6"), opus],
  [bedrock("global.anthropic.claude-sonnet-5-5"), sonnet],
  [bedrock("global.anthropic.claude-sonnet-5-6"), sonnet],
  [bedrock("global.anthropic.claude-haiku-5-5"), haiku],
  [bedrock("global.anthropic.claude-fable-5-2"), fable],
  // source: https://openrouter.ai/api/v1/models (read 2026-12-28), same as https://platform.claude.com/docs/en/about-claude/pricing
  [openrouter("anthropic/claude-opus-5.5"), opus],
  [openrouter("anthropic/claude-sonnet-5.5"), sonnet],
  [openrouter("anthropic/claude-haiku-5.5"), haiku],
  [openrouter("anthropic/claude-fable-5.2"), fable],
  // source: https://openrouter.ai/api/v1/models (read 2026-12-02)
  [openrouter("google/gemma-4-31b-it:free"), free],
  [openrouter("google/gemma-4-26b-a4b-it:free"), free],
  [openrouter("nvidia/nemotron-3-ultra-550b-a55b:free"), free],
  // source: https://openrouter.ai/api/v1/models (read 2026-12-05). Cache writes round up.
  [openai("gpt-6.1-sol"), gpt61Sol],
  [openrouter("google/gemini-4-hydrogen"), rates(1_500_000, 83_334, 83_334, 75_000, 7_500_000)],
  [google("gemini-4-carbon"), geminiCarbon],
  [google("gemini-4-hydrogen"), geminiHydrogen],
];

const tableKey = (spec: ModelSpec) => `${spec.provider}:${spec.id}`;
const priceTable = new Map(priced.map(([spec, price]) => [tableKey(spec), price]));

/** Every model Carl can price, in table order. Free models charge nothing per token. */
export const PRICED_MODELS: readonly { readonly spec: ModelSpec; readonly free: boolean }[] =
  Object.freeze(
    priced.map(([spec, price]) => ({
      spec,
      free: price.input === 0 && price.output === 0,
    })),
  );

export function findModelPrice(spec: ModelSpec): ModelPrice | undefined {
  return priceTable.get(tableKey(spec));
}

export function modelPrice(spec: ModelSpec): ModelPrice {
  const price = findModelPrice(spec);
  if (!price) throw new ModelPriceUnavailableError();
  return price;
}

export const quoteModelCost: PriceQuote = (spec, input) => {
  const price = modelPrice(spec);
  return "usage" in input
    ? actualModelCost(price, input.usage)
    : maxModelCost(price, input.inputTokensEstimate, input.maxOutputTokens);
};

/**
 * Cloudflare Browser Run on Workers Paid: $0.09 per browser hour, which is 25 micro-USD a second.
 * source: https://developers.cloudflare.com/browser-run/pricing/
 */
export function quoteBrowserCost(seconds: number) {
  return microUsd(25 * Math.ceil(seconds));
}

export function quoteSandboxCost(seconds: number) {
  return sandboxMaxCost("standard-1", seconds);
}
