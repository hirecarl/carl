import { ValidationError, memberId, workspaceId } from "@carl/core";
import { z } from "zod";

// source: https://docs.slack.dev/reference/interaction-payloads/block_actions-payload
// source: https://docs.slack.dev/reference/interaction-payloads/view-interactions-payload
const team = z.object({ id: workspaceId });
const user = z.object({ id: memberId });

const action = z.object({
  action_id: z.string().min(1).max(255),
  value: z.string().max(2_000).optional(),
  selected_option: z.object({ value: z.string().max(150) }).optional(),
  selected_conversations: z.array(z.string().max(32)).max(100).optional(),
});

const stateValue = z.object({
  type: z.string(),
  value: z.string().nullish(),
  selected_user: z.string().nullish(),
  selected_users: z.array(z.string()).max(100).nullish(),
  selected_option: z.object({ value: z.string().max(150) }).nullish(),
});

const blockActions = z.object({
  type: z.literal("block_actions"),
  team,
  user,
  trigger_id: z.string().min(1),
  actions: z.array(action).min(1),
  view: z.object({ type: z.string() }).optional(),
  /**
   * Where the button is. A message container has `channel_id` and `message_ts`; an App Home or
   * modal container has only `view_id`. Routes that need a message read those fields themselves.
   */
  container: z
    .object({
      channel_id: z.string().min(1).max(64).optional(),
      message_ts: z.string().min(1).max(64).optional(),
    })
    .optional(),
});

const viewSubmission = z.object({
  type: z.literal("view_submission"),
  team,
  user,
  view: z.object({
    callback_id: z.string(),
    private_metadata: z.string(),
    state: z.object({ values: z.record(z.string(), z.record(z.string(), stateValue)) }),
  }),
});

export const interaction = z.discriminatedUnion("type", [blockActions, viewSubmission]);
export type Interaction = z.output<typeof interaction>;
export type BlockActions = z.output<typeof blockActions>;
export type ViewSubmission = z.output<typeof viewSubmission>;

/** The route key: the first action's id, or the submitted modal's callback id. */
export function interactionKey(payload: Interaction) {
  return payload.type === "block_actions"
    ? (payload.actions[0]?.action_id ?? "")
    : payload.view.callback_id;
}

/** A plain-text, users-select or static-select input whose block and action share one id. */
export function inputValue(view: ViewSubmission["view"], id: string) {
  const value = view.state.values[id]?.[id];
  return value?.value ?? value?.selected_user ?? value?.selected_option?.value ?? undefined;
}

/** Parses a field of an interaction; a bad value is an invalid Slack request. */
export function readField<Output>(schema: z.ZodType<Output>, value: unknown): Output {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ValidationError("Invalid Slack interaction field");
  return parsed.data;
}

/** A button's value that holds JSON. */
export const buttonJson = z.string().transform((text): unknown => JSON.parse(text));
/** The name of the thread agent a button belongs to. */
export const threadName = z.string().min(1).max(512);
