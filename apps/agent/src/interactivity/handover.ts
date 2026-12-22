import { handoverJob, withinAckBudget } from "../job.js";
import { acknowledged } from "./types.js";
import type { InteractionRoute } from "./types.js";

export const handoverRoute: InteractionRoute = {
  prefix: "handover:",
  async handle(payload, context) {
    if (payload.type !== "block_actions") return acknowledged();
    const [action] = payload.actions;
    const [scheduleId, offerId] = action?.value?.split(":") ?? [];
    const job = handoverJob.safeParse({
      kind: "handover",
      scheduleId,
      offerId,
      decision: action?.action_id.slice("handover:".length),
      memberId: payload.user.id,
      workspaceId: payload.team.id,
    });
    if (job.success)
      await withinAckBudget(() => context.env.CARL_JOBS.send(job.data), context.startedAt);
    return acknowledged();
  },
};
