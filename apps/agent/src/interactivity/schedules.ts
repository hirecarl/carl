import { SCHEDULE_ACTIONS, noticeModal } from "@carl/slack";
import { getAgentByName } from "agents";
import { z } from "zod";
import { scheduleResult } from "../connections-api.js";
import { publishHome } from "../home-tab.js";
import { modeServices } from "../wiring/mode.js";
import { slackPlatform } from "../wiring/slack.js";
import { readField } from "./payloads.js";
import { acknowledged } from "./types.js";
import type { InteractionRoute } from "./types.js";

const scheduleId = z.string().regex(/^[a-z2-7]{6}$/);

const actions = new Map<string, { action: "pause" | "resume"; worked: "paused" | "active" }>([
  [SCHEDULE_ACTIONS.pause, { action: "pause", worked: "paused" }],
  [SCHEDULE_ACTIONS.resume, { action: "resume", worked: "active" }],
]);

/** Pause and Resume in App Home. A member changes only schedules they created. */
export const schedulesRoute: InteractionRoute = {
  prefix: "myschedules:",
  async handle(payload, context) {
    if (payload.type !== "block_actions") return acknowledged();
    const [pressed] = payload.actions;
    const change = actions.get(pressed?.action_id ?? "");
    if (!change) return acknowledged();
    const { env, config, logger } = context;
    const workspaceId = payload.team.id;
    const member = payload.user.id;
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId);
    const slack = slackPlatform(env, config, logger);
    const refresh = () => {
      context.later("home.refresh_failed", () => publishHome(context, workspaceId, member));
    };
    // The view a member holds proves nothing, so access is checked again.
    if (
      (await slack.isOutsider(workspaceId, member)) ||
      !(await workspace.mayUseCarl(workspaceId, member))
    ) {
      logger.warn("home.action.refused", { workspaceId, memberId: member, action: change.action });
      refresh();
      return acknowledged();
    }
    const { orgId } = await modeServices(env, config).credentials(workspaceId);
    const result = await workspace.changeSchedule({
      workspaceId,
      orgId,
      memberId: member,
      isAdmin: false,
      scheduleId: readField(scheduleId, pressed?.value),
      action: change.action,
    });
    if (result !== change.worked)
      await slack.openModal(
        workspaceId,
        payload.trigger_id,
        noticeModal("Scheduled task", scheduleResult[result]),
      );
    refresh();
    return acknowledged();
  },
};
