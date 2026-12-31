import { ModelPriceUnavailableError, microUsd } from "@carl/core";
import type { MediaUsage, MicroUsd, ModelSpec } from "@carl/core";
import { ceilDivide, nonNegativeInteger } from "./integer.js";

/** Micro-USD per million tokens, and per audio minute where a provider prices that way. */
export interface MediaPrice {
  readonly textInput: number;
  readonly mediaInput: number;
  readonly textOutput: number;
  readonly mediaOutput: number;
  readonly minute?: number;
}

function tokens(
  textInput: number,
  mediaInput: number,
  textOutput: number,
  mediaOutput: number,
): MediaPrice {
  return { textInput, mediaInput, textOutput, mediaOutput };
}

// Standard tier, verified 2026-12-29.
// source: https://ai.google.dev/gemini-api/docs/pricing. The speech price is the one from
// 2027-01-01; it was half that before.
// source: https://developers.openai.com/api/docs/pricing
const mediaPrices = new Map<string, MediaPrice>([
  ["google:gemini-nano-banana-2.1", tokens(1_500_000, 1_500_000, 7_500_000, 30_000_000)],
  ["google:gemini-3.8-flash-lite-tts", tokens(1_000_000, 1_000_000, 12_000_000, 12_000_000)],
  ["openai:gpt-image-2.6-flare", tokens(5_000_000, 8_000_000, 30_000_000, 30_000_000)],
]);

export function quoteMediaCost(spec: ModelSpec, usage: MediaUsage): MicroUsd {
  const price = mediaPrices.get(`${spec.provider}:${spec.id}`);
  if (!price) throw new ModelPriceUnavailableError();
  const perMillion =
    BigInt(price.textInput) * nonNegativeInteger(usage.textInput) +
    BigInt(price.mediaInput) * nonNegativeInteger(usage.mediaInput) +
    BigInt(price.textOutput) * nonNegativeInteger(usage.textOutput) +
    BigInt(price.mediaOutput) * nonNegativeInteger(usage.mediaOutput);
  const perMinute = BigInt(price.minute ?? 0) * nonNegativeInteger(Math.ceil(usage.seconds ?? 0));
  return microUsd(ceilDivide(perMillion, 1_000_000n) + ceilDivide(perMinute, 60n));
}
