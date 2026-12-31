import type { Logger, MemberId, WorkspaceId } from "@carl/core";
import { isSlackRejection, sendWelcomeDm, slackErrorCode } from "@carl/slack";
import { getAgentByName } from "agents";
import { errorCode } from "./wiring/config.js";
import type { agentConfig } from "./wiring/config.js";
import { selfHostIdentity } from "./wiring/knowledge-install.js";

export async function welcomeSelfHost(
  env: Env,
  config: ReturnType<typeof agentConfig>,
  logger: Logger,
  { workspaceId, userId }: { workspaceId: WorkspaceId; userId: MemberId },
) {
  if (config.CARL_MODE !== "selfhost") return;
  const { CARL_ADMIN_USER_ID: admin, SLACK_BOT_TOKEN: botToken } = config;
  if (admin !== undefined && userId !== admin) return;

  try {
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
    if (!(await workspace.selfHostWelcome(workspaceId, { kind: "check" }))) return;
    // Setup buttons and App Home settings accept only Slack admins, whoever CARL_ADMIN_USER_ID is.
    const canSetUp = await workspace.isWorkspaceAdmin(workspaceId, userId);
    if (admin === undefined && !canSetUp) return;

    const identity = await selfHostIdentity(botToken);
    if (identity.team_id !== workspaceId) return;
    const claim = crypto.randomUUID();
    if (!(await workspace.selfHostWelcome(workspaceId, { kind: "claim", claim }))) return;

    const progress: { posting: boolean } = { posting: false };
    try {
      await sendWelcomeDm(
        {
          botToken,
          installerUserId: userId,
          ...(identity.team && { teamName: identity.team }),
          homeModelKeys: canSetUp && Boolean(config.secretsKey),
          channelLearning: canSetUp && config.CARL_CHANNEL_LEARNING,
          connections: canSetUp && config.mcp !== undefined,
          coding: Boolean(
            env.CODE_SANDBOX &&
            config.GITHUB_APP_ID &&
            config.GITHUB_APP_PRIVATE_KEY &&
            config.GITHUB_APP_SLUG,
          ),
        },
        () => {
          progress.posting = true;
        },
      );
    } catch (error) {
      logger.warn("slack.welcome.send_failed", { workspaceId, code: slackErrorCode(error) });
      if (!progress.posting || isSlackRejection(error)) {
        await workspace.selfHostWelcome(workspaceId, { kind: "release", claim });
      }
    }
  } catch (error) {
    logger.warn("slack.welcome.failed", { workspaceId, code: errorCode(error) });
  }
}
