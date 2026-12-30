import { NotInstalledError } from "@carl/core";
import type { Logger, OrgId } from "@carl/core";
import { SlackChatPlatform } from "@carl/slack";
import type { agentConfig } from "./config.js";
import { modeServices } from "./mode.js";

/** Slack for request handlers: the bot token comes from the mode's installation store. */
export function slackPlatform(
  env: Env,
  config: ReturnType<typeof agentConfig>,
  logger: Logger,
  expectedOrg?: { orgId: OrgId | null },
) {
  const services = modeServices(env, config);
  return new SlackChatPlatform(
    {
      async botToken(workspaceId) {
        const { token, orgId } = await services.credentials(workspaceId);
        if (expectedOrg && (orgId ?? null) !== expectedOrg.orgId) throw new NotInstalledError();
        return token;
      },
    },
    logger,
  );
}
