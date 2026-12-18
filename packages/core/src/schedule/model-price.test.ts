import { expect, it } from "vitest";
import { microUsd } from "../money.js";
import { scheduleModelCostsNoMore } from "./model-price.js";

function rates(input: number, output: number) {
  return { input: microUsd(input), output: microUsd(output) };
}

it.each([
  [2, 10, true],
  [1, 5, true],
  [3, 5, false],
  [1, 11, false],
])("compares input %i and output %i against the default", (input, output, allowed) => {
  expect(scheduleModelCostsNoMore(rates(input, output), rates(2, 10))).toBe(allowed);
});

it("requires a known price for both models", () => {
  const free = rates(0, 0);
  expect(scheduleModelCostsNoMore(undefined, free)).toBe(false);
  expect(scheduleModelCostsNoMore(free, undefined)).toBe(false);
});

it("compares long-context rates at both models' thresholds", () => {
  const standard = rates(1, 5);
  const longContext = { above: 100_000, rates: rates(2, 10) };
  const baseline = { ...standard, longContext };
  expect(scheduleModelCostsNoMore(baseline, baseline)).toBe(true);
  expect(scheduleModelCostsNoMore(baseline, standard)).toBe(false);
  const earlierTier = { ...standard, longContext: { ...longContext, above: 90_000 } };
  expect(scheduleModelCostsNoMore(earlierTier, baseline)).toBe(false);
  expect(scheduleModelCostsNoMore(baseline, earlierTier)).toBe(true);
});
