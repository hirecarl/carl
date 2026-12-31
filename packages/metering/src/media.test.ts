import { ModelPriceUnavailableError } from "@carl/core";
import { expect, it } from "vitest";
import { quoteMediaCost } from "./media.js";

const none = { textInput: 0, mediaInput: 0, textOutput: 0, mediaOutput: 0 };

it.each([
  ["google", "gemini-nano-banana-2.1", { textInput: 100, mediaOutput: 1_120 }, 33_750],
  ["google", "gemini-3.8-flash-lite-tts", { textInput: 100, mediaOutput: 1_500 }, 18_100],
  ["openai", "gpt-image-2.6-flare", { mediaInput: 1_000, mediaOutput: 1_449 }, 51_470],
] as const)("prices %s %s by what each kind of token costs", (provider, id, used, cost) => {
  expect(quoteMediaCost({ provider, id }, { ...none, ...used })).toBe(cost);
});

it("refuses to price a model it has no price for", () => {
  expect(() => quoteMediaCost({ provider: "openai", id: "other" }, none)).toThrow(
    ModelPriceUnavailableError,
  );
});
