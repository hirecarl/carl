import { parseAgentEnv } from "@carl/config";
import { ConfigError } from "@carl/core";
import { parse } from "jsonc-parser";
import type { ParseError } from "jsonc-parser";
import { existsSync, readFileSync } from "node:fs";
import { URL } from "node:url";
import { parseEnv } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";

const migrations = z.array(z.object({ tag: z.string(), new_sqlite_classes: z.array(z.string()) }));
const observability = z.object({ enabled: z.boolean(), redact_query_string: z.boolean() });
const config = z.looseObject({
  assets: z.looseObject({ directory: z.string() }),
  name: z.string(),
  migrations,
  queues: z.unknown(),
  observability,
  vars: z.record(z.string(), z.json()),
  env: z
    .object({
      hosted: z.looseObject({ observability }),
      sandbox: z.looseObject({
        name: z.string(),
        migrations,
        queues: z.unknown(),
        observability,
        vars: z.unknown(),
      }),
    })
    .optional(),
});

function loadConfig(path: string) {
  const errors: ParseError[] = [];
  const value: unknown = parse(readFileSync(new URL(path, import.meta.url), "utf8"), errors, {
    allowTrailingComma: true,
  });
  expect(errors).toEqual([]);
  return config.parse(value);
}

function omit(object: object, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
}

function sharedConfig(value: z.infer<typeof config>) {
  return {
    ...omit(value, ["$schema", "main", "env"]),
    assets: omit(value.assets, ["directory"]),
  };
}

it("keeps the Deploy button config in sync with the agent's base config", () => {
  const root = loadConfig("../../../wrangler.jsonc");
  const agent = loadConfig("../wrangler.jsonc");
  expect(root.env).toBeUndefined();
  expect(sharedConfig(root)).toEqual(sharedConfig(agent));
});

it("adds the sandbox to the same self-host Worker with the same migrations, vars, and queues", () => {
  const root = loadConfig("../../../wrangler.jsonc");
  const agent = loadConfig("../wrangler.jsonc");
  expect(agent.env?.sandbox.name).toBe(root.name);
  expect(agent.env?.sandbox.migrations).toEqual(agent.migrations);
  expect(agent.env?.sandbox.queues).toEqual(agent.queues);
  expect(agent.env?.sandbox.vars).toEqual(agent.vars);
});

it("keeps query strings out of the logs in every environment", () => {
  const { observability, env } = loadConfig("../wrangler.jsonc");
  const redacted = { enabled: true, redact_query_string: true };
  expect(observability).toEqual(redacted);
  expect(env?.hosted.observability).toEqual(redacted);
  expect(env?.sandbox.observability).toEqual(redacted);
});

it.each([{}, { MODEL_PROVIDER: "openrouter" }])(
  "prompts for the secrets required at self-host startup with overrides %j",
  (overrides) => {
    const { vars } = loadConfig("../../../wrangler.jsonc");
    const prompts = new Set(
      [".dev.vars.example", ".env.example"]
        .map((file) => new URL(`../../../${file}`, import.meta.url))
        .filter((file) => existsSync(file))
        .flatMap((file) => Object.keys(parseEnv(readFileSync(file, "utf8")))),
    );
    const env = { ...vars, ...overrides };
    try {
      expect(parseAgentEnv(env).CARL_MODE).toBe("selfhost");
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      expect(error.keys.filter((name) => !prompts.has(name))).toEqual([]);
      const fixtures = Object.fromEntries(error.keys.map((name) => [name, "fixture-secret"]));
      expect(parseAgentEnv({ ...env, ...fixtures }).CARL_MODE).toBe("selfhost");
    }
  },
);
