import { expect, it } from "vitest";
import { modelChoices, ownKeyDefault } from "../src/model-choices.js";

it("offers hosted workspaces Claude on Bedrock, GPT and Gemini, never OpenRouter or free models", () => {
  const choices = modelChoices(true, () => true);
  const providers = new Set(choices.map(({ provider }) => provider));
  expect(providers.has("openrouter")).toBe(false);
  expect(choices).toEqual(
    expect.arrayContaining([
      { provider: "bedrock", id: "global.anthropic.claude-opus-5-5" },
      { provider: "bedrock", id: "global.anthropic.claude-sonnet-5-5" },
      { provider: "openai", id: "gpt-6.1-sol" },
      { provider: "google", id: "gemini-4-carbon" },
    ]),
  );
});

it("offers only providers that have a key", () => {
  const choices = modelChoices(true, (provider) => provider === "openai");
  expect(choices).toEqual([{ provider: "openai", id: "gpt-6.1-sol" }]);
});

it.each([
  ["anthropic", "claude-"],
  ["bedrock", "global.anthropic.claude-"],
] as const)("keeps %s models that need prompt retention off hosted credits", (provider, prefix) => {
  const sonnet = { provider, id: `${prefix}sonnet-5-6` };
  const retained = ["opus-5-6", "fable-5-2"].map((id) => ({ provider, id: prefix + id }));
  const hosted = modelChoices(true, (key) => key === provider);
  const ownKey = modelChoices(false, (key) => key === provider);
  expect(hosted).toContainEqual(sonnet);
  for (const model of retained) {
    expect(hosted).not.toContainEqual(model);
    expect(ownKey).toContainEqual(model);
  }
  expect(ownKey).toContainEqual(sonnet);
  expect(ownKeyDefault(ownKey)).toEqual({ provider, id: `${prefix}sonnet-5-5` });
});

it("keeps OpenRouter models for self-hosted workspaces with an OpenRouter key", () => {
  const choices = modelChoices(false, (provider) => provider === "openrouter");
  expect(choices.length).toBeGreaterThan(0);
  expect(choices.every(({ provider }) => provider === "openrouter")).toBe(true);
});
