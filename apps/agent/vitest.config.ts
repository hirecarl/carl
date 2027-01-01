import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig, defineProject } from "vitest/config";

const wrangler = { configPath: "./wrangler.jsonc" };
const bindings = {
  MODEL_PROVIDER: "anthropic",
  MODEL_ID: "claude-sonnet-5-5",
  SLACK_SIGNING_SECRET: "fixture-signing-secret",
  ANTHROPIC_API_KEY: "fixture-model-key",
  OPENROUTER_API_KEY: "fixture-router-key",
  MAX_OUTPUT_TOKENS: 32,
  CARL_AGENT_URL: "https://carl.example.test",
  MCP_TOKEN_ENCRYPTION_KEY: btoa("\x08".repeat(32)),
};

function loopProject(mode: "hosted" | "selfhost") {
  return defineProject({
    plugins: [
      cloudflareTest(async () => ({
        // The coding loop tests supply their own container workspace implementation.
        config: false,
        main: "./src/index.ts",
        remoteBindings: false,
        miniflare: {
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            THREAD_AGENT: { className: "ThreadAgent", useSQLite: true },
            WORKSPACE_AGENT: { className: "WorkspaceAgent", useSQLite: true },
            CODE_SANDBOX: { className: "CodeSandbox", useSQLite: true },
          },
          ...(mode === "hosted" ? { d1Databases: ["DB"] } : {}),
          bindings: {
            ...bindings,
            CARL_MODE: mode,
            CARL_PAGES_URL: "https://carl-pages.test",
            GITHUB_WEBHOOK_SECRET: "fixture-github-webhook-secret",
            ...(mode === "hosted"
              ? {
                  SLACK_BOT_TOKEN: "",
                  SLACK_TOKEN_ENCRYPTION_KEY: btoa("\x07".repeat(32)),
                  CARL_FEE_BPS: "1000",
                  // The plan launched yesterday: workspaces installed before it get the grace window.
                  PLAN_LAUNCH_AT: String(Date.now() - 24 * 60 * 60 * 1_000),
                  AI_GATEWAY_BASE_URL: "https://gateway.example.test/v1/account/carl/",
                  CARL_WEB_URL: "https://carl.example.test",
                  TEST_MIGRATIONS: await readD1Migrations("../../packages/db/migrations"),
                }
              : {
                  SLACK_BOT_TOKEN: "fixture-slack-bot",
                  MONTHLY_CAP_USD: "0.1",
                  DEFAULT_MEMBER_LIMIT_USD: "0.05",
                }),
          },
        },
      })),
    ],
    test: {
      name: `${mode}-loop`,
      include: [
        "test/hosted-loop.test.ts",
        "test/schedule-loop.test.ts",
        "test/schedule-edit.test.ts",
        "test/spend-loop.test.ts",
        "test/schedule-mcp.test.ts",
        "test/jobs.test.ts",
        "test/connections-api.test.ts",
        "test/public-api.test.ts",
        "test/wipe.test.ts",
        "test/pages.test.ts",
      ],
    },
  });
}

/** Real Chrome, which Miniflare downloads. Only `pnpm test:browser` runs it. */
const localBrowser = defineProject({
  plugins: [
    cloudflareTest({
      wrangler,
      remoteBindings: false,
      miniflare: {
        bindings: {
          ...bindings,
          SLACK_BOT_TOKEN: "fixture-slack-bot",
          CARL_PAGES_URL: "https://carl-pages.test",
        },
        browserRendering: { binding: "BROWSER" },
      },
    }),
  ],
  test: { name: "browser", include: ["test/local-browser.test.ts", "test/pages-browser.test.ts"] },
});

export default defineConfig({
  test: {
    // With this cache on, Vitest sends a test file's whole module graph to workerd in one
    // WebSocket message. workerd closes the socket above 32 MiB, which shows up as "Worker
    // exited unexpectedly". Without it, each module travels in its own message.
    fsModuleCache: false,
    projects: [
      defineProject({
        test: { name: "config", include: ["test/wrangler-config.test.ts"] },
      }),
      defineProject({
        plugins: [
          cloudflareTest({
            wrangler,
            remoteBindings: false,
            miniflare: {
              bindings: {
                ...bindings,
                SLACK_BOT_TOKEN: "fixture-slack-bot",
                MONTHLY_CAP_USD: "0.05",
                KNOWLEDGE_MODEL_ID: "claude-haiku-5-5",
                // Pre-registered OAuth clients. Asana stays unset for the "not set up" path.
                MCP_GOOGLE_CLIENT_ID: "fixture-google-client",
                MCP_GOOGLE_CLIENT_SECRET: "fixture-google-secret",
                MCP_HUBSPOT_CLIENT_ID: "fixture-hubspot-client",
                MCP_HUBSPOT_CLIENT_SECRET: "fixture-hubspot-secret",
              },
            },
          }),
        ],
        test: {
          name: "selfhost",
          include: ["test/*.test.ts"],
          exclude: [
            "test/hosted-loop.test.ts",
            "test/schedule-loop.test.ts",
            "test/schedule-edit.test.ts",
            "test/spend-loop.test.ts",
            "test/schedule-mcp.test.ts",
            "test/jobs.test.ts",
            "test/connections-api.test.ts",
            "test/public-api.test.ts",
            "test/wipe.test.ts",
            "test/pages.test.ts",
            "test/pages-browser.test.ts",
            "test/media-loop.test.ts",
            "test/wrangler-config.test.ts",
            "test/local-browser.test.ts",
          ],
        },
      }),
      // A cap high enough to hold two images; the other projects keep theirs tight on purpose.
      defineProject({
        plugins: [
          cloudflareTest({
            wrangler,
            remoteBindings: false,
            miniflare: {
              bindings: { ...bindings, SLACK_BOT_TOKEN: "fixture-slack-bot", MONTHLY_CAP_USD: "1" },
            },
          }),
        ],
        test: { name: "media", include: ["test/media-loop.test.ts"] },
      }),
      loopProject("hosted"),
      loopProject("selfhost"),
      ...(process.env.CARL_LOCAL_BROWSER ? [localBrowser] : []),
    ],
  },
});
