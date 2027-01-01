import { createAnthropic } from "@ai-sdk/anthropic";
import { ConfigError } from "@carl/core";
import { modelPrice } from "@carl/metering";
import { expect, it } from "vitest";
import {
  CREDIT_PACKS,
  MAXIMUM_TOP_UP,
  isValidTopUp,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MINIMUM_TOP_UP,
  PLAN_INCLUDED_CREDITS,
  PLAN_PRICE,
  SLACK_ACK_BUDGET_MS,
  coversStripeFee,
  parseAgentEnv,
  parseWebEnv,
} from "./index.js";

const slack = { SLACK_BOT_TOKEN: "dummy-bot", SLACK_SIGNING_SECRET: "dummy-signing" };
const stripe = { STRIPE_SECRET_KEY: "dummy-key", STRIPE_WEBHOOK_SECRET: "dummy-signing" };
const hosted = {
  CARL_MODE: "hosted",
  SLACK_SIGNING_SECRET: slack.SLACK_SIGNING_SECRET,
  SLACK_TOKEN_ENCRYPTION_KEY: btoa("x".repeat(32)),
  CARL_FEE_BPS: "977",
};
const web = {
  ...stripe,
  BETTER_AUTH_SECRET: "fixture-".repeat(4),
  BETTER_AUTH_URL: "https://carl.example.test",
  SLACK_CLIENT_ID: "fixture-client",
  SLACK_CLIENT_SECRET: "fixture-client-secret",
  SLACK_TOKEN_ENCRYPTION_KEY: hosted.SLACK_TOKEN_ENCRYPTION_KEY,
  CARL_FEE_BPS: "977",
};

it("uses the metered Claude Sonnet default and the self-host mode", () => {
  const env = parseAgentEnv({ ...slack, ANTHROPIC_API_KEY: "dummy-api", OPENROUTER_API_KEY: "" });
  expect(env.CARL_MODE).toBe("selfhost");
  expect(env.MODEL_PROVIDER).toBe("anthropic");
  expect(env.MAX_OUTPUT_TOKENS).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
  expect(env.LOG_LEVEL).toBe("info");
  const model = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY ?? "" })(env.MODEL_ID);
  expect(modelPrice({ id: model.modelId, provider: env.MODEL_PROVIDER }).input).toBeGreaterThan(0);
  expect(SLACK_ACK_BUDGET_MS).toBe(3_000);
});

it.each([undefined, ""])("parses OpenRouter with an unused Anthropic key of %j", (anthropicKey) => {
  const modelId = "google/gemma-4-31b-it:free";
  expect(
    parseAgentEnv({
      ...slack,
      MODEL_PROVIDER: "openrouter",
      MODEL_ID: modelId,
      OPENROUTER_API_KEY: "dummy-router",
      ANTHROPIC_API_KEY: anthropicKey,
    }),
  ).toMatchObject({
    MODEL_PROVIDER: "openrouter",
    MODEL_ID: modelId,
    OPENROUTER_API_KEY: "dummy-router",
    ANTHROPIC_API_KEY: undefined,
  });
});

it.each([
  { provider: "anthropic", required: "ANTHROPIC_API_KEY", other: "OPENROUTER_API_KEY" },
  { provider: "openrouter", required: "OPENROUTER_API_KEY", other: "ANTHROPIC_API_KEY" },
])("requires $required for $provider", ({ provider, required, other }) => {
  for (const value of [undefined, "", " \t "]) {
    expect(() =>
      parseAgentEnv({
        ...slack,
        MODEL_PROVIDER: provider,
        [required]: value,
        [other]: "dummy-sensitive",
      }),
    ).toThrow(new ConfigError([required]));
  }
});

it("allows OpenAI without any provider keys", () => {
  expect(parseAgentEnv({ ...slack, MODEL_PROVIDER: "openai" }).MODEL_PROVIDER).toBe("openai");
});

it("parses limits exactly and accepts an OpenAI configuration", () => {
  expect(
    parseAgentEnv({
      ...slack,
      CARL_MODE: "selfhost",
      MODEL_PROVIDER: "openai",
      MODEL_ID: "gpt-test",
      OPENAI_API_KEY: "dummy-key",
      MAX_OUTPUT_TOKENS: "123",
      MONTHLY_CAP_USD: "5.000001",
      DEFAULT_MEMBER_LIMIT_USD: "0",
      LOG_LEVEL: "debug",
    }),
  ).toMatchObject({
    CARL_MODE: "selfhost",
    MODEL_PROVIDER: "openai",
    MODEL_ID: "gpt-test",
    MAX_OUTPUT_TOKENS: 123,
    MONTHLY_CAP_USD: 5_000_001,
    DEFAULT_MEMBER_LIMIT_USD: 0,
    LOG_LEVEL: "debug",
  });
});

it("accepts GitHub credentials in self-host mode only as a complete set", () => {
  const selfHost = { ...slack, ANTHROPIC_API_KEY: "fixture-anthropic" };
  const key = "-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----";
  const fields = {
    GITHUB_APP_ID: "123",
    GITHUB_APP_SLUG: "carl-fixture",
    GITHUB_APP_PRIVATE_KEY: key,
  };
  expect(parseAgentEnv(selfHost).GITHUB_APP_ID).toBeUndefined();
  expect(
    parseAgentEnv({ ...selfHost, ...fields, GITHUB_APP_PRIVATE_KEY: key.replaceAll("\n", "\\n") }),
  ).toMatchObject(fields);
  for (const name of Object.keys(fields)) {
    expect(() => parseAgentEnv({ ...selfHost, ...fields, [name]: "" })).toThrow(
      new ConfigError([name]),
    );
  }
});

it("parses hosted provider settings and an optional HTTPS gateway", () => {
  const gateway = "https://gateway.example.test/v1/account/gateway";
  expect(
    parseAgentEnv({
      ...hosted,
      SLACK_BOT_TOKEN: "",
      AI_GATEWAY_BASE_URL: gateway,
      MODEL_PROVIDER: "openai",
      MODEL_ID: "gpt-test",
      OPENAI_API_KEY: "fixture-openai",
      MAX_OUTPUT_TOKENS: "123",
      LOG_LEVEL: "debug",
    }),
  ).toMatchObject({
    CARL_MODE: "hosted",
    SLACK_BOT_TOKEN: undefined,
    SLACK_TOKEN_ENCRYPTION_KEY: hosted.SLACK_TOKEN_ENCRYPTION_KEY,
    CARL_FEE_BPS: 977,
    AI_GATEWAY_BASE_URL: gateway,
    MODEL_PROVIDER: "openai",
    MODEL_ID: "gpt-test",
    OPENAI_API_KEY: "fixture-openai",
    MAX_OUTPUT_TOKENS: 123,
    LOG_LEVEL: "debug",
  });
  expect(
    parseAgentEnv({ ...hosted, AI_GATEWAY_BASE_URL: "", ANTHROPIC_API_KEY: "fixture-anthropic" }),
  ).toMatchObject({ AI_GATEWAY_BASE_URL: undefined, MODEL_PROVIDER: "anthropic" });
});

it("caps coding jobs a day on a workspace's own key at 50 unless configured", () => {
  const base = { ...hosted, ANTHROPIC_API_KEY: "fixture" };
  expect(parseAgentEnv(base)).toMatchObject({ BYOK_SANDBOX_DAILY_CAP: 50 });
  expect(parseAgentEnv({ ...base, BYOK_SANDBOX_DAILY_CAP: "5" })).toMatchObject({
    BYOK_SANDBOX_DAILY_CAP: 5,
  });
  for (const bad of ["0", "10001", "many"]) {
    expect(() => parseAgentEnv({ ...base, BYOK_SANDBOX_DAILY_CAP: bad })).toThrow(
      new ConfigError(["BYOK_SANDBOX_DAILY_CAP"]),
    );
  }
});

it("reads the plan launch time, unset by default", () => {
  const base = { ...hosted, ANTHROPIC_API_KEY: "fixture" };
  expect(Reflect.get(parseAgentEnv(base), "PLAN_LAUNCH_AT")).toBeUndefined();
  expect(parseAgentEnv({ ...base, PLAN_LAUNCH_AT: "1800000000000" })).toMatchObject({
    PLAN_LAUNCH_AT: 1_800_000_000_000,
  });
  expect(
    Reflect.get(parseAgentEnv({ ...base, PLAN_LAUNCH_AT: "" }), "PLAN_LAUNCH_AT"),
  ).toBeUndefined();
  expect(() => parseAgentEnv({ ...base, PLAN_LAUNCH_AT: "soon" })).toThrow(
    new ConfigError(["PLAN_LAUNCH_AT"]),
  );
});

it.each([
  ["SLACK_SIGNING_SECRET", undefined],
  ["SLACK_BOT_TOKEN", "fixture-bot"],
  ["SLACK_TOKEN_ENCRYPTION_KEY", undefined],
  ["SLACK_TOKEN_ENCRYPTION_KEY", "bad-base64"],
  ["SLACK_TOKEN_ENCRYPTION_KEY", btoa("x".repeat(31))],
  ["SLACK_TOKEN_ENCRYPTION_KEY", btoa("x".repeat(33))],
  ["CARL_FEE_BPS", undefined],
  ["CARL_FEE_BPS", 626],
  ["AI_GATEWAY_BASE_URL", "http://gateway.example.test"],
])("rejects an invalid hosted %s (%j)", (key, value) => {
  expect(() => parseAgentEnv({ ...hosted, ANTHROPIC_API_KEY: "fixture", [key]: value })).toThrow(
    new ConfigError([key]),
  );
});

it.each([
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["bedrock", "AWS_BEARER_TOKEN_BEDROCK"],
  ["google", "GOOGLE_GENERATIVE_AI_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
])("requires a hosted key for %s", (provider, key) => {
  expect(() => parseAgentEnv({ ...hosted, MODEL_PROVIDER: provider })).toThrow(
    new ConfigError([key]),
  );
});

it("never routes hosted Carl through OpenRouter", () => {
  expect(() =>
    parseAgentEnv({ ...hosted, MODEL_PROVIDER: "openrouter", OPENROUTER_API_KEY: "fixture" }),
  ).toThrow(new ConfigError(["MODEL_PROVIDER"]));
});

it("accepts Bedrock with an API key or a full IAM key pair, in us-east-1 by default", () => {
  const bedrock = {
    ...hosted,
    MODEL_PROVIDER: "bedrock",
    MODEL_ID: "global.anthropic.claude-opus-5-5",
  };
  expect(parseAgentEnv({ ...bedrock, AWS_BEARER_TOKEN_BEDROCK: "fixture" })).toMatchObject({
    MODEL_PROVIDER: "bedrock",
    AWS_REGION: "us-east-1",
  });
  expect(
    parseAgentEnv({
      ...bedrock,
      AWS_ACCESS_KEY_ID: "fixture-id",
      AWS_SECRET_ACCESS_KEY: "fixture-secret",
      AWS_REGION: "eu-west-1",
    }),
  ).toMatchObject({ AWS_REGION: "eu-west-1" });
  expect(() => parseAgentEnv({ ...bedrock, AWS_ACCESS_KEY_ID: "fixture-id" })).toThrow(
    new ConfigError(["AWS_SECRET_ACCESS_KEY"]),
  );
  expect(() =>
    parseAgentEnv({ ...bedrock, AWS_BEARER_TOKEN_BEDROCK: "fixture", AWS_REGION: "mars" }),
  ).toThrow(new ConfigError(["AWS_REGION"]));
});

it("lists missing or malformed keys without exposing values", () => {
  expect(() => parseAgentEnv({})).toThrow(
    "Missing or invalid configuration keys: ANTHROPIC_API_KEY, SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET",
  );
  expect(() =>
    parseAgentEnv({ ...slack, ANTHROPIC_API_KEY: "dummy-sensitive", MONTHLY_CAP_USD: "bad" }),
  ).toThrow("Missing or invalid configuration keys: MONTHLY_CAP_USD");
  expect(() => parseWebEnv({})).toThrow(new ConfigError(Object.keys(web).sort()));
});

it("requires the fee on the smallest credit pack to cover domestic card fees", () => {
  expect(CREDIT_PACKS).toEqual([10_000_000, 25_000_000, 50_000_000]);
  expect(CREDIT_PACKS.every((pack) => isValidTopUp(pack))).toBe(true);
  expect(isValidTopUp(MINIMUM_TOP_UP)).toBe(true);
  expect(isValidTopUp(MAXIMUM_TOP_UP)).toBe(true);
  expect(
    [5_000_000, 9_000_000, 10_500_000, 501_000_000, 0, -5_000_000].some((v) => isValidTopUp(v)),
  ).toBe(false);
  expect(coversStripeFee(626)).toBe(false);
  expect(coversStripeFee(627)).toBe(true);
  expect(parseWebEnv(web).CARL_FEE_BPS).toBe(977);
  for (const fee of [626, -1, 10_001, "600.5"]) {
    expect(() => parseWebEnv({ ...web, CARL_FEE_BPS: fee })).toThrow(
      new ConfigError(["CARL_FEE_BPS"]),
    );
  }
});

it("normalizes the HTTPS origin and allows HTTP on localhost", () => {
  expect(parseWebEnv({ ...web, BETTER_AUTH_URL: `${web.BETTER_AUTH_URL}/` })).toEqual({
    ...web,
    CARL_FEE_BPS: 977,
  });
  expect(parseWebEnv({ ...web, BETTER_AUTH_URL: "http://localhost:5173/" }).BETTER_AUTH_URL).toBe(
    "http://localhost:5173",
  );
});

it.each([
  ["BETTER_AUTH_URL", "http://carl.example.test"],
  ["BETTER_AUTH_URL", "https://carl.example.test/path"],
  ["BETTER_AUTH_URL", "https://user@carl.example.test"],
  ["BETTER_AUTH_URL", "https://carl.example.test/?next=foo"],
  ["BETTER_AUTH_SECRET", "too-short"],
  ["SLACK_CLIENT_ID", ""],
  ["SLACK_CLIENT_SECRET", undefined],
  ["SLACK_TOKEN_ENCRYPTION_KEY", "invalid"],
])("rejects an invalid web %s (%j)", (key, value) => {
  expect(() => parseWebEnv({ ...web, [key]: value })).toThrow(new ConfigError([key]));
});

it("enables MCP only with both an agent origin and a dedicated key", () => {
  const base = { ...slack, ANTHROPIC_API_KEY: "dummy-api" };
  const key = btoa("m".repeat(32));
  expect(
    parseAgentEnv({ ...base, CARL_AGENT_URL: "https://agent.example.test" }).mcp,
  ).toBeUndefined();
  expect(parseAgentEnv({ ...base, MCP_TOKEN_ENCRYPTION_KEY: key }).mcp).toBeUndefined();
  expect(parseAgentEnv({ ...base, MCP_TOKEN_ENCRYPTION_KEY: key }).secretsKey).toBe(key);
  expect(
    parseAgentEnv({
      ...base,
      CARL_AGENT_URL: "http://127.0.0.1:8787/",
      MCP_TOKEN_ENCRYPTION_KEY: key,
      MCP_ALLOW_PRIVATE_HOSTS: "true",
    }).mcp,
  ).toEqual({
    baseUrl: "http://127.0.0.1:8787",
    secret: key,
    allowPrivate: true,
    oauthClients: {},
  });
  expect(
    parseAgentEnv({
      ...hosted,
      ANTHROPIC_API_KEY: "dummy-api",
      CARL_AGENT_URL: "https://agent.example.test/",
      MCP_TOKEN_ENCRYPTION_KEY: key,
      MCP_ALLOW_PRIVATE_HOSTS: "TRUE",
    }).mcp,
  ).toMatchObject({ baseUrl: "https://agent.example.test", allowPrivate: false });
  expect(() =>
    parseAgentEnv({
      ...base,
      CARL_AGENT_URL: "http://agent.example.test",
      MCP_TOKEN_ENCRYPTION_KEY: key,
    }),
  ).toThrow(new ConfigError(["CARL_AGENT_URL"]));
});

it("reads each vendor's pre-registered OAuth client only when both variables are set", () => {
  const mcp = {
    ...slack,
    ANTHROPIC_API_KEY: "dummy-api",
    CARL_AGENT_URL: "https://agent.example.test",
    MCP_TOKEN_ENCRYPTION_KEY: btoa("m".repeat(32)),
  };
  expect(
    parseAgentEnv({
      ...mcp,
      MCP_GOOGLE_CLIENT_ID: "fixture-google-id",
      MCP_GOOGLE_CLIENT_SECRET: " fixture-google-secret ",
      MCP_HUBSPOT_CLIENT_ID: "fixture-hubspot-id",
      MCP_ASANA_CLIENT_ID: "fixture-asana-id",
      MCP_ASANA_CLIENT_SECRET: " ",
    }).mcp?.oauthClients,
  ).toEqual({ google: { clientId: "fixture-google-id", clientSecret: "fixture-google-secret" } });
  expect(
    parseAgentEnv({
      ...mcp,
      MCP_GOOGLE_CLIENT_ID: "fixture-google-id",
      MCP_GOOGLE_CLIENT_SECRET: "fixture-google-secret",
      MCP_GOOGLE_WORKSPACES: " T0FIXTURE1, T0FIXTURE2 ",
      MCP_ASANA_WORKSPACES: "T0FIXTURE1",
    }).mcp?.oauthClients,
  ).toEqual({
    google: {
      clientId: "fixture-google-id",
      clientSecret: "fixture-google-secret",
      workspaces: ["T0FIXTURE1", "T0FIXTURE2"],
    },
  });
});

it("exposes the agent origin on its own, without the MCP key", () => {
  const base = { ...slack, ANTHROPIC_API_KEY: "dummy-api" };
  expect(parseAgentEnv(base).agentUrl).toBeUndefined();
  expect(parseAgentEnv({ ...base, CARL_AGENT_URL: " " }).agentUrl).toBeUndefined();
  expect(parseAgentEnv({ ...base, CARL_AGENT_URL: "https://agent.example.test/" }).agentUrl).toBe(
    "https://agent.example.test",
  );
  expect(parseAgentEnv({ ...base, CARL_AGENT_URL: "http://localhost:8787" }).agentUrl).toBe(
    "http://localhost:8787",
  );
});

it("reads the optional Customer portal configuration that only allows cancelling", () => {
  expect(parseWebEnv(web).STRIPE_PLAN_PORTAL_CONFIG_ID).toBeUndefined();
  expect(
    parseWebEnv({ ...web, STRIPE_PLAN_PORTAL_CONFIG_ID: " bpc_1AbC " })
      .STRIPE_PLAN_PORTAL_CONFIG_ID,
  ).toBe("bpc_1AbC");
  expect(() => parseWebEnv({ ...web, STRIPE_PLAN_PORTAL_CONFIG_ID: "price_1AbC" })).toThrow(
    new ConfigError(["STRIPE_PLAN_PORTAL_CONFIG_ID"]),
  );
});

it("prices the plan at $39 and reads its optional Stripe price id", () => {
  expect(PLAN_PRICE).toBe(39_000_000);
  expect(PLAN_INCLUDED_CREDITS).toBe(39_000_000);
  expect(parseWebEnv(web).STRIPE_PLAN_PRICE_ID).toBeUndefined();
  expect(parseWebEnv({ ...web, STRIPE_PLAN_PRICE_ID: "" }).STRIPE_PLAN_PRICE_ID).toBeUndefined();
  expect(parseWebEnv({ ...web, STRIPE_PLAN_PRICE_ID: " price_1AbC " }).STRIPE_PLAN_PRICE_ID).toBe(
    "price_1AbC",
  );
  expect(() => parseWebEnv({ ...web, STRIPE_PLAN_PRICE_ID: "prod_1AbC" })).toThrow(
    new ConfigError(["STRIPE_PLAN_PRICE_ID"]),
  );
});

it("turns pages on only at an origin that shares no cookies with Carl's own", () => {
  const selfhost = {
    ...slack,
    ANTHROPIC_API_KEY: "dummy-api",
    CARL_AGENT_URL: "https://carl.example.test",
  };
  const site = {
    ...hosted,
    ANTHROPIC_API_KEY: "dummy-api",
    CARL_AGENT_URL: "https://example.test",
    CARL_WEB_URL: "https://example.test",
  };
  expect(parseAgentEnv(selfhost).pagesUrl).toBeUndefined();
  for (const url of ["https://carl-pages.test/", "https://pages.example.test"])
    expect(parseAgentEnv({ ...selfhost, CARL_PAGES_URL: url }).pagesUrl).toBe(new URL(url).origin);
  for (const url of [
    "https://carl.example.test",
    "https://carl.example.test:8443",
    "https://pages.carl.example.test",
    "https://example.test",
    "http://carl-pages.test",
    "https://carl-pages.test/path",
  ])
    expect(() => parseAgentEnv({ ...selfhost, CARL_PAGES_URL: url })).toThrow("CARL_PAGES_URL");

  expect(parseAgentEnv({ ...site, CARL_PAGES_URL: "https://carl-pages.test" }).pagesUrl).toBe(
    "https://carl-pages.test",
  );
  expect(() => parseAgentEnv({ ...site, CARL_PAGES_URL: "https://pages.example.test" })).toThrow(
    "CARL_PAGES_URL",
  );
  expect(() =>
    parseAgentEnv({ ...site, CARL_WEB_URL: "", CARL_PAGES_URL: "https://carl-pages.test" }),
  ).toThrow("CARL_WEB_URL");
});
