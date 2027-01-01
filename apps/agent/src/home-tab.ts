import type { Logger, MemberId, WorkspaceId } from "@carl/core";
import { getAgentByName } from "agents";
import { errorCode } from "./wiring/config.js";
import type { agentConfig } from "./wiring/config.js";
import { modeServices } from "./wiring/mode.js";
import { slackPlatform } from "./wiring/slack.js";

export interface HomeContext {
  readonly env: Env;
  readonly config: ReturnType<typeof agentConfig>;
  readonly logger: Logger;
  readonly mascotUrl: string;
}

/** The mascot is served by this worker, next to the Slack routes. */
export function mascotUrl(requestUrl: string) {
  const url = new URL("/brand/carl.png", requestUrl);
  // A local tunnel may terminate HTTPS before forwarding the Slack request to Wrangler.
  url.protocol = "https:";
  return url.href;
}

/** Reads this member's App Home state from the WorkspaceAgent and publishes it. */
export async function publishHome(
  context: HomeContext,
  workspaceId: WorkspaceId,
  member: MemberId,
) {
  const { env, config, logger } = context;
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
  const slack = slackPlatform(env, config, logger);
  // Guests and members an admin left out see why, and none of the settings (ADR 0058).
  if (
    (await slack.isOutsider(workspaceId, member)) ||
    !(await workspace.mayUseCarl(workspaceId, member))
  ) {
    await slack.publishNoAccessHome(workspaceId, member);
    return;
  }
  const [state, { learningAllowed }] = await Promise.all([
    workspace.homeState({ workspaceId, memberId: member }),
    modeServices(env, config).credentials(workspaceId),
  ]);
  const learning = config.CARL_CHANNEL_LEARNING && learningAllowed;
  // Home still publishes, without the channel picker, when the install lookup fails.
  const channels =
    learning && state.isAdmin
      ? await workspace.learningChannels(workspaceId).catch((error: unknown) => {
          logger.warn("home.learning_channels_failed", { workspaceId, code: errorCode(error) });
          return undefined;
        })
      : undefined;
  await slack.publishHome(
    workspaceId,
    member,
    state,
    context.mascotUrl,
    learning ? { ideas: config.CARL_PROACTIVE_IDEAS, channels } : undefined,
  );
}
