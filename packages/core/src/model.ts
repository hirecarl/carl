import type { LanguageModel, LanguageModelUsage } from "ai";
import { z } from "zod";
import type { WorkspaceId } from "./ids.js";
import type { MicroUsd } from "./money.js";

export type ModelProvider = "anthropic" | "bedrock" | "openai" | "google" | "openrouter";

export interface ModelSpec {
  readonly provider: ModelProvider;
  readonly id: string;
}

export const modelSpec = z.object({
  provider: z.enum(["anthropic", "bedrock", "openai", "google", "openrouter"]),
  id: z.string().min(1).max(200),
});

export function modelOptionValue(spec: ModelSpec): string {
  return `${spec.provider}:${spec.id}`;
}

export interface ModelKeyProvider {
  resolve(
    workspaceId: WorkspaceId,
    spec: ModelSpec,
  ): Promise<{ model: LanguageModel; spec: ModelSpec; stoppedUsage?: StoppedUsageResolver }>;
}

export interface StoppedUsageResolver {
  observe(raw: unknown): void;
  resolve(): Promise<ReportedStoppedUsage | { reference: string } | undefined>;
}

export interface ReportedStoppedUsage {
  readonly usage: LanguageModelUsage;
  readonly providerCostUsd?: number;
}

export type PriceQuote = (
  spec: ModelSpec,
  input: { inputTokensEstimate: number; maxOutputTokens: number } | { usage: LanguageModelUsage },
) => MicroUsd;
