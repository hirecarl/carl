import type { ModelProvider, ModelSpec } from "@carl/core";
import { DEFAULT_MODEL_ID, PRICED_MODELS } from "@carl/metering";

// These models require 30-day retention unless the provider account has an exemption.
// https://platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements
const requiresRetention = new Set([
  "claude-fable-5-2",
  "claude-opus-5-6",
  "global.anthropic.claude-fable-5-2",
  "global.anthropic.claude-opus-5-6",
]);

/**
 * Models an admin may choose: priced, served by apps/agent and with a key.
 * Carl's hosted credits exclude free models, OpenRouter and models that require prompt retention.
 */
export function modelChoices(hosted: boolean, hasKey: (provider: ModelProvider) => boolean) {
  return PRICED_MODELS.flatMap(({ spec, free }) =>
    hasKey(spec.provider) &&
    !(hosted && (free || spec.provider === "openrouter" || requiresRetention.has(spec.id)))
      ? [spec]
      : [],
  );
}

export function sameModel(left: ModelSpec, right: ModelSpec) {
  return left.provider === right.provider && left.id === right.id;
}

/**
 * On a workspace's own key, the model Carl starts with for each provider: the everyday mid-tier
 * one, so the workspace never pays top-tier rates without an admin choosing them.
 */
const ownKeyDefaults: readonly ModelSpec[] = [
  { provider: "anthropic", id: DEFAULT_MODEL_ID },
  { provider: "openai", id: "gpt-6.1-sol" },
  { provider: "google", id: "gemini-4-hydrogen" },
  { provider: "openrouter", id: "anthropic/claude-sonnet-5.5" },
  { provider: "bedrock", id: "global.anthropic.claude-sonnet-5-5" },
];

/** The first option that is its provider's everyday model, else the first option. */
export function ownKeyDefault(options: readonly ModelSpec[]): ModelSpec | undefined {
  return (
    options.find((spec) => ownKeyDefaults.some((chosen) => sameModel(chosen, spec))) ?? options[0]
  );
}
