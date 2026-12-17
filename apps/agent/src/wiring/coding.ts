import type { parseAgentEnv } from "@carl/config";
import { orgId } from "@carl/core";
import type { CodeWorkspace, Logger, OrgId } from "@carl/core";
import { D1GitHubInstallations, GitHubApp, GitHubCodeHost, SelfHostCodeHost } from "@carl/github";
import { quoteSandboxCost } from "@carl/metering";
import { codeWorkspace } from "../code-workspace.js";

export interface CodingOverrides {
  readonly githubFetch?: typeof fetch;
  readonly workspace?: (threadName: string) => CodeWorkspace;
}

const selfHostOrg = orgId.parse("selfhost");

export function wireGitHubAccess(
  env: Env,
  config: ReturnType<typeof parseAgentEnv>,
  linkedOrg: OrgId | undefined,
  logger: Logger,
  overrides?: CodingOverrides,
) {
  const {
    GITHUB_APP_ID: appId,
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_SLUG: slug,
  } = config;
  if (!appId || !privateKey || !slug) return;

  const app = new GitHubApp({ appId, privateKey }, overrides?.githubFetch);
  if (config.CARL_MODE === "selfhost") {
    const host = new SelfHostCodeHost(app, slug, logger);
    return { orgId: selfHostOrg, host, installUrl: host.installUrl };
  }
  if (!env.DB || !linkedOrg) return;
  const host = new GitHubCodeHost(app, new D1GitHubInstallations(env.DB), slug, logger);
  return {
    orgId: linkedOrg,
    host,
    installUrl: host.installUrl,
    ...(config.CARL_WEB_URL && { webUrl: config.CARL_WEB_URL }),
  };
}

export function wireCoding(
  sandbox: Env["CODE_SANDBOX"],
  github: ReturnType<typeof wireGitHubAccess>,
  overrides?: CodingOverrides,
) {
  if (!sandbox || !github) return;
  return {
    ...github,
    workspace: overrides?.workspace ?? ((name: string) => codeWorkspace(sandbox.getByName(name))),
    quoteSandbox: quoteSandboxCost,
  };
}
