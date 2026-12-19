import type { MicroUsd } from "../money.js";

interface Rates {
  readonly input: MicroUsd;
  readonly output: MicroUsd;
}

interface ModelRates extends Rates {
  readonly longContext?: { readonly above: number; readonly rates: Rates };
}

function ratesAt(price: ModelRates, inputTokens: number): Rates {
  const tier = price.longContext;
  return tier && inputTokens > tier.above ? tier.rates : price;
}

/** Compare uncached input and output rates wherever either model changes price. */
export function scheduleModelCostsNoMore(
  price: ModelRates | undefined,
  baseline: ModelRates | undefined,
): boolean {
  if (!price || !baseline) return false;
  return [0, (price.longContext?.above ?? 0) + 1, (baseline.longContext?.above ?? 0) + 1].every(
    (inputTokens) => {
      const chosen = ratesAt(price, inputTokens);
      const limit = ratesAt(baseline, inputTokens);
      return chosen.input <= limit.input && chosen.output <= limit.output;
    },
  );
}
