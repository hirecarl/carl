import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { parse, printParseErrorCode } from "jsonc-parser";

const repository = "https://github.com/hirecarl/carl";
const buttonDocs = ["README.md", "apps/agent/README.md", "apps/web/public/start.md"];
const configFile = "wrangler.jsonc";

function readConfig(read) {
  const errors = [];
  const config = parse(read(configFile), errors, { allowTrailingComma: true });
  if (errors.length) {
    const { error, offset } = errors[0];
    throw new Error(`${configFile}: ${printParseErrorCode(error)} at offset ${offset}`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`${configFile} must contain a configuration object.`);
  }
  return config;
}

function checkLinks(read, problems) {
  for (const file of buttonDocs) {
    const links = read(file).matchAll(
      /https?:\/\/deploy\.workers\.cloudflare\.com\b[^\s<>"'`)\]]*/gi,
    );
    let found = false;
    for (const [link] of links) {
      const url = new URL(link.replaceAll("&amp;", "&"));
      if (url.pathname === "/button" && !url.search) continue;
      found = true;
      if (
        url.origin !== "https://deploy.workers.cloudflare.com" ||
        url.pathname !== "/" ||
        url.hash ||
        url.searchParams.size !== 1 ||
        url.searchParams.get("url") !== repository
      ) {
        problems.push(`${file}: the Deploy button must target ${repository} at the repo root.`);
      }
    }
    if (!found) problems.push(`${file}: missing Deploy to Cloudflare link.`);
  }
}

function checkBindings(config, problems) {
  for (const [section, field] of [
    ["d1_databases", "database_id"],
    ["kv_namespaces", "id"],
    ["hyperdrive", "id"],
    ["secrets_store_secrets", "store_id"],
  ]) {
    for (const binding of config[section] ?? []) {
      if (Object.hasOwn(binding, field)) {
        problems.push(
          `${section}.${binding.binding}: omit ${field} for a fresh Cloudflare account.`,
        );
      }
    }
  }
  for (const [section, field] of [
    ["r2_buckets", "bucket_name"],
    ["vectorize", "index_name"],
  ]) {
    for (const binding of config[section] ?? []) {
      if (/[<>]/.test(binding[field] ?? "")) {
        problems.push(`${section}.${binding.binding}: use a resource name for ${field}.`);
      }
    }
  }

  for (const binding of config.durable_objects?.bindings ?? []) {
    if (Object.hasOwn(binding, "script_name")) {
      problems.push(`Durable Object ${binding.name}: bind to a class in this Worker.`);
    }
  }
  if (config.containers?.length) {
    problems.push(
      "Keep containers in a separate deploy config. Cloudflare does not list them for button provisioning.",
    );
  }

  // The button provisions queues from producer bindings, including the dead letter queue.
  const queues = new Set(config.queues?.producers?.map(({ queue }) => queue));
  for (const { queue, dead_letter_queue: deadLetterQueue } of config.queues?.consumers ?? []) {
    for (const name of deadLetterQueue ? [queue, deadLetterQueue] : [queue]) {
      if (!queues.has(name))
        problems.push(`Queue ${name}: add a producer binding for provisioning.`);
    }
  }
}

export function checkDeployButton(read, exists) {
  const problems = [];
  if (!exists(configFile)) return [`Missing root ${configFile}.`];
  if (["wrangler.json", "wrangler.toml"].some(exists)) {
    problems.push(
      `Keep ${configFile} as the only root Wrangler config so the button and CI use the same file.`,
    );
  }
  const config = readConfig(read);
  checkBindings(config, problems);
  checkLinks(read, problems);

  const manifest = JSON.parse(read("package.json"));
  if (
    !/^pnpm@\d+\.\d+\.\d+(?:[-+].+)?$/.test(manifest.packageManager) ||
    !exists("pnpm-lock.yaml") ||
    ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"].some(exists)
  ) {
    problems.push(
      "Workers Builds must select pnpm from pnpm-lock.yaml and pin its version in package.json.",
    );
  }
  if (
    manifest.scripts?.deploy !== "wrangler deploy" ||
    manifest.scripts.predeploy ||
    manifest.scripts.postdeploy
  ) {
    problems.push(
      "Update the CI dry-run command before changing the root deploy script or its hooks.",
    );
  }

  const promptFiles = [".dev.vars.example", ".env.example"].filter(exists);
  const prompts = new Set(promptFiles.flatMap((file) => Object.keys(parseEnv(read(file)))));
  // Carl documents its startup prompts in package.json. The agent config test checks the runtime schema.
  const resourceNames = new Set([
    ...Object.values(config).flatMap((value) =>
      Array.isArray(value) ? value.map((entry) => entry?.binding) : [],
    ),
    ...(config.durable_objects?.bindings ?? []).map(({ name }) => name),
    ...(config.queues?.producers ?? []).map(({ binding }) => binding),
    config.ai?.binding,
    config.assets?.binding,
  ]);
  const secrets = new Set([
    ...Object.keys(manifest.cloudflare?.bindings ?? {}).filter(
      (name) => !Object.hasOwn(config.vars ?? {}, name) && !resourceNames.has(name),
    ),
    ...(config.secrets?.required ?? []),
  ]);
  for (const key of secrets) {
    if (!prompts.has(key)) {
      problems.push(`${key}: add a prompt to root .dev.vars.example or .env.example.`);
    }
  }
  return problems;
}

if (import.meta.main) {
  try {
    const problems = checkDeployButton((file) => readFileSync(file, "utf8"), existsSync);
    if (problems.length) {
      for (const problem of problems) console.error(problem);
      process.exitCode = 1;
    } else {
      console.log(
        "Deploy button checks passed (root config, bindings, secret prompts, links, and commands).",
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
