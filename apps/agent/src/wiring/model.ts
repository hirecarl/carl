import { createAmazonBedrockAnthropic } from "@ai-sdk/amazon-bedrock/anthropic";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { ConfigError } from "@carl/core";
import type { ModelKeyProvider, ModelSpec, WorkspaceId } from "@carl/core";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { wrapLanguageModel } from "ai";
import { anthropicStoppedUsage } from "./anthropic-stopped.js";
import type { agentConfig } from "./config.js";
import { openRouterStoppedUsage } from "./openrouter-stopped.js";
import { openRouterUsageMiddleware } from "./openrouter-usage.js";

type KeyedProvider = "anthropic" | "google" | "openrouter" | "openai";
type Provider = KeyedProvider | "bedrock";

/** Amazon Bedrock: an API key, or an IAM access key pair. */
export type BedrockCredentials =
  | { readonly region: string; readonly apiKey: string }
  | { readonly region: string; readonly accessKeyId: string; readonly secretAccessKey: string };

export type ModelKeys = Readonly<
  Partial<Record<KeyedProvider, string | undefined>> & { bedrock?: BedrockCredentials | undefined }
>;

const keyNames = {
  anthropic: "ANTHROPIC_API_KEY",
  bedrock: "AWS_BEARER_TOKEN_BEDROCK",
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
} as const satisfies Record<Provider, string>;

const providers = new Set<string>(Object.keys(keyNames));
const isProvider = (provider: string): provider is Provider => providers.has(provider);

/** Bedrock credentials from the environment, when complete. */
export function bedrockCredentials(env: {
  readonly AWS_REGION: string;
  readonly AWS_BEARER_TOKEN_BEDROCK?: string | undefined;
  readonly AWS_ACCESS_KEY_ID?: string | undefined;
  readonly AWS_SECRET_ACCESS_KEY?: string | undefined;
}): BedrockCredentials | undefined {
  const region = env.AWS_REGION;
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return {
      region,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    };
  }
  return env.AWS_BEARER_TOKEN_BEDROCK
    ? { region, apiKey: env.AWS_BEARER_TOKEN_BEDROCK }
    : undefined;
}

export function environmentModelKeys(config: ReturnType<typeof agentConfig>) {
  return {
    anthropic: config.ANTHROPIC_API_KEY,
    bedrock: bedrockCredentials(config),
    google: config.GOOGLE_GENERATIVE_AI_API_KEY,
    openai: config.OPENAI_API_KEY,
    openrouter: config.OPENROUTER_API_KEY,
  };
}

class SdkModelKeyProvider implements ModelKeyProvider {
  constructor(
    private readonly keys: ModelKeys,
    private readonly fetcher?: typeof fetch,
    private readonly baseURLs?: Readonly<Partial<Record<KeyedProvider, string>>>,
  ) {}

  resolve(_workspaceId: WorkspaceId, spec: ModelSpec) {
    const { provider } = spec;
    if (!isProvider(provider)) {
      throw new ConfigError(
        "apps/agent supports MODEL_PROVIDER=anthropic, bedrock, google, openai or openrouter",
      );
    }
    const fetcher = this.fetcher ?? fetch;
    if (provider === "bedrock") {
      const credentials = this.keys.bedrock;
      if (!credentials) throw new ConfigError([keyNames.bedrock]);
      // Claude through Bedrock's native Anthropic Messages API, so prompt caching and
      // thinking behave as they do on the Claude API.
      return Promise.resolve({
        model: createAmazonBedrockAnthropic({ ...credentials, fetch: fetcher })(spec.id),
        spec,
      });
    }
    const apiKey = this.keys[provider];
    if (!apiKey) throw new ConfigError([keyNames[provider]]);
    const baseURL = this.baseURLs?.[provider];
    const options = {
      apiKey,
      ...(baseURL === undefined ? {} : { baseURL }),
    };
    if (provider === "anthropic") {
      return Promise.resolve({
        model: createAnthropic({ ...options, fetch: fetcher })(spec.id),
        spec,
        stoppedUsage: anthropicStoppedUsage(fetcher, apiKey, spec.id, baseURL),
      });
    }
    if (provider === "google") {
      return Promise.resolve({
        model: createGoogleGenerativeAI({ ...options, fetch: fetcher })(spec.id),
        spec,
      });
    }
    if (provider === "openai") {
      // The model ID is the deployment name on OpenAI-compatible hosts such as Azure OpenAI.
      // Reasoning models such as gpt-6.1-sol only take function tools through the Responses API;
      // the AI SDK refuses Carl's tools on Chat Completions for them.
      return Promise.resolve({
        model: createOpenAI({ ...options, fetch: fetcher }).responses(spec.id),
        spec,
      });
    }
    const tracked = openRouterStoppedUsage(fetcher, apiKey);
    return Promise.resolve({
      model: wrapLanguageModel({
        model: createOpenRouter({ ...options, fetch: tracked.fetch, compatibility: "strict" }).chat(
          spec.id,
        ),
        middleware: openRouterUsageMiddleware,
      }),
      spec,
      stoppedUsage: tracked.stoppedUsage,
    });
  }
}

/** Self-host: a key saved in App Home wins over the environment's key for that provider. */
export class ByokModelKeyProvider extends SdkModelKeyProvider {
  constructor(
    environment: ModelKeys,
    stored: Partial<Record<"anthropic" | "google" | "openai" | "openrouter", string>>,
    fetcher?: typeof fetch,
  ) {
    super(
      {
        ...environment,
        anthropic: stored.anthropic ?? environment.anthropic,
        google: stored.google ?? environment.google,
        openai: stored.openai ?? environment.openai,
        openrouter: stored.openrouter ?? environment.openrouter,
      },
      fetcher,
    );
  }
}

/** Hosted: Carl's own keys. Claude runs on Bedrock and nothing routes through OpenRouter. */
export class PlatformModelKeyProvider extends SdkModelKeyProvider {
  constructor(keys: ModelKeys, gateway?: string, fetcher?: typeof fetch, openaiBaseURL?: string) {
    const base = gateway?.replace(/\/+$/, "");
    super({ ...keys, openrouter: undefined }, fetcher, {
      ...(base ? { anthropic: `${base}/anthropic/v1` } : {}),
      ...(openaiBaseURL ? { openai: openaiBaseURL.replace(/\/+$/, "") } : {}),
    });
  }
}
