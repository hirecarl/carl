import type { QueueJob } from "../job.js";
import { withinAckBudget } from "../job.js";
import { errorCode } from "../wiring/config.js";
import type { HomeContext } from "../home-tab.js";
import type { Interaction } from "./payloads.js";

export interface InteractionContext extends HomeContext {
  /** When the request arrived, for Slack's three-second acknowledgement budget. */
  readonly startedAt: number;
  /** Work that may outlast Slack's three-second acknowledgement. */
  readonly later: (name: string, work: () => Promise<unknown>) => void;
}

/** Handles every interaction whose action id or modal callback id starts with `prefix`. */
export interface InteractionRoute {
  readonly prefix: string;
  handle(payload: Interaction, context: InteractionContext): Promise<Response>;
}

export const acknowledged = () => new Response(null, { status: 200 });

/** Queues a button press inside Slack's three seconds. A failure is logged and thrown. */
export async function queuePress(context: InteractionContext, job: QueueJob, failedEvent: string) {
  try {
    await withinAckBudget(() => context.env.CARL_JOBS.send(job), context.startedAt);
  } catch (error) {
    const { workspaceId } = job.kind === "message" ? job.message : job;
    context.logger.error(failedEvent, { workspaceId, code: errorCode(error) });
    throw error;
  }
}

/** Keeps a modal open with an error under the named input block. */
export function inputErrors(errors: Record<string, string>) {
  return Response.json({ response_action: "errors", errors });
}

/** Replaces the open modal with the next step. */
export function updateModal(view: unknown) {
  return Response.json({ response_action: "update", view });
}
