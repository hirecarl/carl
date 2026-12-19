import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDeployButton } from "./check-deploy-button.mjs";

const button = "https://deploy.workers.cloudflare.com/?url=https://github.com/hirecarl/carl";

function check(overrides = {}) {
  const files = {
    "wrangler.jsonc": '{ // Cloudflare accepts JSONC\n "name": "carl", }',
    "package.json": JSON.stringify({
      packageManager: "pnpm@12.10.1",
      scripts: { deploy: "wrangler deploy" },
      cloudflare: { bindings: { API_TOKEN: { description: "API token" } } },
    }),
    "pnpm-lock.yaml": "",
    ".dev.vars.example": "API_TOKEN=\n",
    "README.md": `[![Deploy](https://deploy.workers.cloudflare.com/button)](${button})`,
    "apps/agent/README.md": `<a href="${button}">Deploy</a>`,
    "apps/web/public/start.md": `Deploy at ${button}`,
    ...overrides,
  };
  return checkDeployButton(
    (file) => files[file],
    (file) => files[file] !== undefined,
  );
}

test("accepts JSONC, an alternative prompt file, and provisionable bindings", () => {
  const config = {
    d1_databases: [{ binding: "DB", database_name: "carl" }],
    kv_namespaces: [{ binding: "CACHE" }],
    r2_buckets: [{ binding: "BUCKET", bucket_name: "carl-files" }],
    durable_objects: { bindings: [{ name: "AGENT", class_name: "Agent" }] },
    queues: {
      producers: [{ queue: "jobs" }, { queue: "jobs-dlq" }],
      consumers: [{ queue: "jobs", dead_letter_queue: "jobs-dlq" }],
    },
  };
  assert.deepEqual(check(), []);
  assert.deepEqual(
    check({
      "wrangler.jsonc": JSON.stringify(config),
      ".dev.vars.example": undefined,
      ".env.example": "API_TOKEN=\n",
    }),
    [],
  );
});

test("fails on missing, malformed, or competing root configs", () => {
  assert.match(check({ "wrangler.jsonc": undefined }).join("\n"), /Missing root wrangler/);
  assert.throws(() => check({ "wrangler.jsonc": '{ "name": }' }), /wrangler\.jsonc: ValueExpected/);
  assert.match(check({ "wrangler.json": "{}" }).join("\n"), /only root Wrangler config/);
});

test("rejects account-specific IDs, undocumented placeholders, and missing queue bindings", () => {
  const config = {
    d1_databases: [{ binding: "DB", database_id: "<your-d1-database-id>" }],
    kv_namespaces: [{ binding: "CACHE", id: "0123456789abcdef0123456789abcdef" }],
    r2_buckets: [{ binding: "BUCKET", bucket_name: "<bucket-name>" }],
    durable_objects: { bindings: [{ name: "AGENT", script_name: "external-worker" }] },
    queues: {
      producers: [{ queue: "jobs" }],
      consumers: [{ queue: "jobs", dead_letter_queue: "dlq" }],
    },
    containers: [{ class_name: "AGENT" }],
  };
  const problems = check({ "wrangler.jsonc": JSON.stringify(config) }).join("\n");
  for (const message of [
    /DB: omit database_id/,
    /CACHE: omit id/,
    /BUCKET: use a resource name/,
    /AGENT: bind to a class/,
    /Queue dlq/,
    /Keep containers/,
  ]) {
    assert.match(problems, message);
  }
});

test("requires actual prompts even when package.json describes the secret", () => {
  const problems = check({
    "wrangler.jsonc": '{"secrets":{"required":["OTHER_TOKEN"]}}',
    ".dev.vars.example": "# API_TOKEN=\n",
  }).join("\n");
  assert.match(problems, /API_TOKEN: add a prompt/);
  assert.match(problems, /OTHER_TOKEN: add a prompt/);
});

test("requires links to the same repo root in all three documents", () => {
  assert.match(check({ "README.md": "" }).join("\n"), /README\.md: missing Deploy/);
  for (const link of [
    button.replace("hirecarl/carl", "another/repo"),
    `${button}/tree/main/apps/agent`,
  ]) {
    assert.match(
      check({ "apps/web/public/start.md": `${button}\n${link}` }).join("\n"),
      /start\.md: the Deploy button must target/,
    );
  }
});

test("rejects an install or deploy path that CI cannot reproduce", () => {
  const problems = check({
    "yarn.lock": "",
    "package.json": JSON.stringify({
      packageManager: "pnpm@12.10.1",
      scripts: { deploy: "wrangler deploy && echo unsafe" },
    }),
  }).join("\n");
  assert.match(problems, /Workers Builds must select pnpm/);
  assert.match(problems, /Update the CI dry-run command/);
});
