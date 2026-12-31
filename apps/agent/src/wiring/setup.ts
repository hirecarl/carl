import { agentConfig } from "./config.js";
import { setupStatus } from "./setup-status.js";

export function selfHostSetup(env: Env) {
  if (env.CARL_MODE === "hosted") return;
  const config = agentConfig(env);
  if (config.CARL_MODE === "hosted") return;
  return {
    signingSecret: config.SLACK_SIGNING_SECRET,
    githubConfigured: Boolean(
      config.GITHUB_APP_ID && config.GITHUB_APP_SLUG && config.GITHUB_APP_PRIVATE_KEY,
    ),
    sandboxAvailable: Boolean(env.CODE_SANDBOX),
    status: () => setupStatus(env, config),
  };
}
