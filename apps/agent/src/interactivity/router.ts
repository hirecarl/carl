import { approvalRoute } from "./approval.js";
import { browserRoute } from "./browser.js";
import { handoverRoute } from "./handover.js";
import { homeRoute } from "./home.js";
import { onboardingRoute } from "./onboarding.js";
import { questionRoute } from "./question.js";
import { schedulesRoute } from "./schedules.js";
import { interaction, interactionKey, readField } from "./payloads.js";
import { acknowledged } from "./types.js";
import type { InteractionContext, InteractionRoute } from "./types.js";

/** Append a route to handle another feature's buttons or modals. */
const routes: readonly InteractionRoute[] = [
  homeRoute,
  approvalRoute,
  onboardingRoute,
  handoverRoute,
  browserRoute,
  schedulesRoute,
  questionRoute,
];

export function routeInteraction(payload: unknown, context: InteractionContext): Promise<Response> {
  const parsed = readField(interaction, payload);
  const key = interactionKey(parsed);
  const route = routes.find(({ prefix }) => key.startsWith(prefix));
  if (route) return route.handle(parsed, context);
  context.logger.debug("slack.interaction.unrouted", {
    type: parsed.type,
    workspaceId: parsed.team.id,
  });
  return Promise.resolve(acknowledged());
}
