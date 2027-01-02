import {
  ConfigError,
  ValidationError,
  addMicroUsd,
  mcpOAuthClientVars,
  mcpOAuthVendor,
  usd,
} from "@carl/core";
import type { McpOAuthClient, McpOAuthVendor } from "@carl/core";
import { DEFAULT_MODEL_ID, applyFee } from "@carl/metering";
import { z } from "zod";

const mode = z.enum(["selfhost", "hosted"]).default("selfhost");
export type CarlMode = z.output<typeof mode>;

/** The hosted plan: one price per workspace per month, all of it granted as included credits. */
export const PLAN_PRICE = usd(39);
export const PLAN_INCLUDED_CREDITS = usd(39);
export const MINIMUM_TOP_UP = usd(10);
export const MAXIMUM_TOP_UP = usd(500);
export const CREDIT_PACKS = Object.freeze([usd(10), usd(25), usd(50)]);

/** A buyer may type any whole-dollar amount from the minimum to the maximum. */
export function isValidTopUp(amount: bigint | number): boolean {
  const value = BigInt(amount);
  return (
    value >= BigInt(MINIMUM_TOP_UP) && value <= BigInt(MAXIMUM_TOP_UP) && value % 1_000_000n === 0n
  );
}
export const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;
export const DEFAULT_BYOK_SANDBOX_DAILY_CAP = 50;
export const DEFAULT_BYOK_TOOL_DAILY_CAP = 100;
export const SLACK_ACK_BUDGET_MS = 3_000;

// source: https://stripe.com/pricing (US domestic cards).
const stripeCardFeeBps = 290;
const stripeFixedFee = usd("0.30");

export function coversStripeFee(feeBps: number): boolean {
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 10_000) return false;

  const stripeFee = addMicroUsd(applyFee(MINIMUM_TOP_UP, stripeCardFeeBps), stripeFixedFee);
  // Prepaid credits pay for both the provider cost and our markup.
  const fee = BigInt(feeBps);
  const earned = (BigInt(MINIMUM_TOP_UP) * fee) / (10_000n + fee);
  return earned >= BigInt(stripeFee);
}

const secret = z.string().trim().min(1);
const optionalSecret = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  secret.optional(),
);

/** Standard base64 encoding of a 32-byte Slack token encryption key. */
export const slackTokenEncryptionKey = z
  .base64()
  .length(44)
  .regex(/[^=]=$/);

const dollars = z.union([z.string(), z.number()]).transform((value, context) => {
  try {
    return usd(value);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    context.addIssue({ code: "custom", message: "Invalid USD amount" });
    return z.NEVER;
  }
});

function envInteger(min: number, max: number) {
  return z
    .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
    .pipe(z.int().min(min).max(max));
}

const feeBps = envInteger(0, 10_000).pipe(z.number().refine(coversStripeFee));
const optionalHttpsUrl = optionalSecret.pipe(z.url({ protocol: /^https$/ }).optional());
// Bedrock region the global inference profiles are called from.
const awsRegion = optionalSecret
  .pipe(
    z
      .string()
      .regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/)
      .optional(),
  )
  .transform((region) => region ?? "us-east-1");

const githubAppId = optionalSecret.pipe(
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional(),
);
const githubAppSlug = optionalSecret.pipe(
  z
    .string()
    .regex(/^[a-z\d]+(?:-[a-z\d]+)*$/)
    .optional(),
);
const githubPrivateKey = optionalSecret.pipe(
  z
    .string()
    .transform((key) => key.replace(/\\n/g, "\n").replace(/\r\n/g, "\n"))
    .pipe(
      z
        .string()
        .regex(/^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PRIVATE KEY-----$/),
    )
    .optional(),
);
const githubAppFields = {
  GITHUB_APP_ID: githubAppId,
  GITHUB_APP_SLUG: githubAppSlug,
  GITHUB_APP_PRIVATE_KEY: githubPrivateKey,
};
const githubAppKeys: readonly (keyof typeof githubAppFields)[] = [
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_PRIVATE_KEY",
];

function requireGitHubFields<Env>(
  env: Env,
  context: z.RefinementCtx,
  keys: readonly (keyof Env & string)[],
) {
  if (!keys.some((key) => env[key])) return;
  for (const key of keys) {
    if (!env[key])
      context.addIssue({ code: "custom", path: [key], message: "Required for GitHub App setup" });
  }
}

const optionalOrigin = optionalSecret.pipe(
  z
    .url()
    .transform((value) => new URL(value))
    .refine(
      (url) =>
        (url.protocol === "https:" ||
          (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash &&
        !url.username &&
        !url.password,
    )
    .transform((url) => url.origin)
    .optional(),
);

/** Cookies can reach sub- and superdomains, so pages may live on neither. */
function related(a: string, b: string) {
  const [first, second] = [new URL(a).hostname, new URL(b).hostname];
  return first === second || first.endsWith(`.${second}`) || second.endsWith(`.${first}`);
}

/** Each vendor's pre-registered OAuth client, when both of its variables are set. */
function mcpOAuthClients(env: Readonly<Record<string, unknown>>) {
  const clients: Partial<Record<McpOAuthVendor, McpOAuthClient>> = {};
  for (const vendor of mcpOAuthVendor.options) {
    const vars = mcpOAuthClientVars[vendor];
    const clientId = env[vars.clientId];
    const clientSecret = env[vars.clientSecret];
    const workspaces = env[vars.workspaces];
    if (typeof clientId === "string" && typeof clientSecret === "string")
      clients[vendor] =
        typeof workspaces === "string"
          ? { clientId, clientSecret, workspaces: workspaces.split(/[\s,]+/).filter(Boolean) }
          : { clientId, clientSecret };
  }
  return clients;
}

const mcpFields = z
  .object({
    CARL_AGENT_URL: optionalOrigin,
    CARL_PAGES_URL: optionalOrigin,
    MCP_TOKEN_ENCRYPTION_KEY: optionalSecret.pipe(slackTokenEncryptionKey.optional()),
    MCP_ALLOW_PRIVATE_HOSTS: z.literal("true").optional().catch(undefined).transform(Boolean),
    ...Object.fromEntries(
      Object.values(mcpOAuthClientVars).flatMap(({ clientId, clientSecret, workspaces }) => [
        [clientId, optionalSecret],
        [clientSecret, optionalSecret],
        [workspaces, optionalSecret],
      ]),
    ),
  })
  .transform(({ CARL_AGENT_URL, CARL_PAGES_URL, MCP_TOKEN_ENCRYPTION_KEY, ...env }) => ({
    /** The agent's public origin, for links Carl gives out such as schedule webhook URLs. */
    agentUrl: CARL_AGENT_URL,
    /** The origin Carl publishes pages on, and nothing else (ADR 0057). Unset turns pages off. */
    pagesUrl: CARL_PAGES_URL,
    /** Also seals model keys saved from App Home; needs no agent origin. */
    secretsKey: MCP_TOKEN_ENCRYPTION_KEY,
    mcp:
      CARL_AGENT_URL && MCP_TOKEN_ENCRYPTION_KEY
        ? {
            baseUrl: CARL_AGENT_URL,
            secret: MCP_TOKEN_ENCRYPTION_KEY,
            allowPrivate: env.MCP_ALLOW_PRIVATE_HOSTS,
            oauthClients: mcpOAuthClients(env),
          }
        : undefined,
  }));

const agentFields = {
  HISTORY_CALLS_PER_MINUTE: envInteger(1, 50).default(1),
  HISTORY_PAGE_SIZE: envInteger(1, 1000).default(15),
  BACKFILL_DAYS: envInteger(1, 365).default(30),
  KNOWLEDGE_MODEL_ID: optionalSecret,
  CARL_CHANNEL_LEARNING: z.union([z.boolean(), z.stringbool()]).default(true),
  CARL_PROACTIVE_IDEAS: z.union([z.boolean(), z.stringbool()]).default(true),
  CARL_ADMIN_USER_ID: optionalSecret,
  SLACK_SIGNING_SECRET: secret,
  GITHUB_WEBHOOK_SECRET: optionalSecret,
  MAX_OUTPUT_TOKENS: envInteger(1, Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_OUTPUT_TOKENS),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
};

const agentFieldsByMode = z.intersection(
  mcpFields,
  z.intersection(
    z.discriminatedUnion("CARL_MODE", [
      z
        .object({
          ...agentFields,
          ...githubAppFields,
          CARL_MODE: z.literal("selfhost").default("selfhost"),
          SLACK_BOT_TOKEN: secret,
          MONTHLY_CAP_USD: dollars.optional(),
          DEFAULT_MEMBER_LIMIT_USD: dollars.optional(),
        })
        .superRefine((env, context) => {
          requireGitHubFields(env, context, githubAppKeys);
        }),
      z.object({
        ...agentFields,
        CARL_MODE: z.literal("hosted"),
        ...githubAppFields,
        SLACK_BOT_TOKEN: optionalSecret.pipe(z.undefined()),
        SLACK_TOKEN_ENCRYPTION_KEY: slackTokenEncryptionKey,
        CARL_FEE_BPS: feeBps,
        AI_GATEWAY_BASE_URL: optionalHttpsUrl,
        // OpenAI-compatible base URL, for example an Azure OpenAI v1 endpoint.
        OPENAI_BASE_URL: optionalHttpsUrl,
        CARL_WEB_URL: optionalHttpsUrl,
        // Coding server jobs a workspace on its own AI key may start per UTC day.
        // Epoch milliseconds when the plan launched. Workspaces installed earlier keep working on
        // their credits for 30 days after it. Unset means no grace.
        PLAN_LAUNCH_AT: z.preprocess(
          (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
          envInteger(0, 10_000_000_000_000).optional(),
        ),
        BYOK_SANDBOX_DAILY_CAP: envInteger(1, 10_000).default(DEFAULT_BYOK_SANDBOX_DAILY_CAP),
        // Paid tool calls (web search and the like) a workspace on its own key may make per UTC day.
        BYOK_TOOL_DAILY_CAP: envInteger(1, 100_000).default(DEFAULT_BYOK_TOOL_DAILY_CAP),
      }),
    ]),
    z
      .object({
        CARL_MODE: mode,
        MODEL_PROVIDER: z
          .enum(["anthropic", "bedrock", "google", "openai", "openrouter"])
          .default("anthropic"),
        MODEL_ID: secret.default(DEFAULT_MODEL_ID),
        ANTHROPIC_API_KEY: optionalSecret,
        OPENAI_API_KEY: optionalSecret,
        OPENROUTER_API_KEY: optionalSecret,
        // Amazon Bedrock: an API key, or an IAM access key pair.
        AWS_BEARER_TOKEN_BEDROCK: optionalSecret,
        AWS_ACCESS_KEY_ID: optionalSecret,
        AWS_SECRET_ACCESS_KEY: optionalSecret,
        AWS_REGION: awsRegion,
        GOOGLE_GENERATIVE_AI_API_KEY: optionalSecret,
      })
      .superRefine((env, context) => {
        if (Boolean(env.AWS_ACCESS_KEY_ID) !== Boolean(env.AWS_SECRET_ACCESS_KEY)) {
          const missing = env.AWS_ACCESS_KEY_ID ? "AWS_SECRET_ACCESS_KEY" : "AWS_ACCESS_KEY_ID";
          context.addIssue({
            code: "custom",
            path: [missing],
            message: "AWS access keys need both the ID and the secret",
          });
        }
        if (env.CARL_MODE === "hosted" && env.MODEL_PROVIDER === "openrouter") {
          context.addIssue({
            code: "custom",
            path: ["MODEL_PROVIDER"],
            message: "Hosted Carl does not route through OpenRouter",
          });
        }
        const requiredKeys = {
          anthropic: "ANTHROPIC_API_KEY",
          bedrock: env.AWS_ACCESS_KEY_ID ? "AWS_SECRET_ACCESS_KEY" : "AWS_BEARER_TOKEN_BEDROCK",
          google: "GOOGLE_GENERATIVE_AI_API_KEY",
          openai: env.CARL_MODE === "hosted" ? "OPENAI_API_KEY" : undefined,
          openrouter: "OPENROUTER_API_KEY",
        } satisfies Record<typeof env.MODEL_PROVIDER, keyof typeof env | undefined>;
        const requiredKey = requiredKeys[env.MODEL_PROVIDER];
        if (requiredKey && !env[requiredKey]) {
          context.addIssue({
            code: "custom",
            path: [requiredKey],
            message: "Required for the selected model provider",
          });
        }
      }),
  ),
);

const agentEnv = agentFieldsByMode.superRefine((env, context) => {
  const { pagesUrl, agentUrl } = env;
  if (!pagesUrl) return;
  const fail = (path: string, message: string) => {
    context.addIssue({ code: "custom", path: [path], message });
  };
  const webUrl = env.CARL_MODE === "hosted" ? env.CARL_WEB_URL : undefined;
  if (env.CARL_MODE === "hosted" && !webUrl)
    fail("CARL_WEB_URL", "Members open hosted pages through the web app's sign-in");
  if ([agentUrl, webUrl].some((url) => url && related(url, pagesUrl)))
    fail("CARL_PAGES_URL", "Pages need a host that shares no cookies with Carl's own");
});

const stripeEnv = z.object({
  STRIPE_SECRET_KEY: secret,
  STRIPE_WEBHOOK_SECRET: secret,
  // The $39 plan can be billed on its own Stripe account. With both set, the plan (subscription
  // Checkout, invoices, subscription events, plan refunds and disputes, the Customer portal) runs
  // on that account and its webhook endpoint is /webhooks/stripe-plan; STRIPE_SECRET_KEY and
  // STRIPE_WEBHOOK_SECRET then serve credits only. With neither, one account serves both.
  STRIPE_PLAN_SECRET_KEY: optionalSecret,
  STRIPE_PLAN_WEBHOOK_SECRET: optionalSecret,
  // The monthly plan's Stripe Price. Without it the plan cannot be bought.
  STRIPE_PLAN_PRICE_ID: optionalSecret.pipe(
    z
      .string()
      .regex(/^price_\w+$/)
      .optional(),
  ),
  // The Customer portal configuration that only allows cancelling at period end. Without it
  // Stripe's default portal configuration is used.
  STRIPE_PLAN_PORTAL_CONFIG_ID: optionalSecret.pipe(
    z
      .string()
      .regex(/^bpc_\w+$/)
      .optional(),
  ),
  CARL_FEE_BPS: feeBps,
});

const webEnv = stripeEnv
  .extend({
    ...githubAppFields,
    GITHUB_CLIENT_ID: optionalSecret,
    GITHUB_CLIENT_SECRET: optionalSecret,
    BETTER_AUTH_SECRET: secret.min(32),
    BETTER_AUTH_URL: z
      .url()
      .transform((value) => new URL(value))
      .refine(
        (url) =>
          (url.protocol === "https:" ||
            (url.protocol === "http:" && url.hostname === "localhost")) &&
          url.pathname === "/" &&
          !url.search &&
          !url.hash &&
          !url.username &&
          !url.password,
      )
      .transform((url) => url.origin),
    SLACK_CLIENT_ID: secret,
    SLACK_CLIENT_SECRET: secret,
    SLACK_TOKEN_ENCRYPTION_KEY: slackTokenEncryptionKey,
    // Shared with the public edge Worker, which vouches for the visitor country and IP.
    EDGE_SHARED_SECRET: optionalSecret,
  })
  .superRefine((env, context) => {
    requireGitHubFields(env, context, [
      ...githubAppKeys,
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
    ]);
  });

function parse<Output>(schema: z.ZodType<Output>, env: unknown): Output {
  const result = schema.safeParse(env);
  if (result.success) return result.data;
  const keys = new Set(result.error.issues.map(({ path }) => String(path[0] ?? "env")));
  throw new ConfigError([...keys].sort());
}

export function parseAgentEnv(env: unknown) {
  return parse(agentEnv, env);
}

export function parseWebEnv(env: unknown) {
  return parse(webEnv, env);
}

export function parseStripeEnv(env: unknown) {
  return parse(stripeEnv, env);
}
