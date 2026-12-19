import { modelOptionValue, resolveScheduleModel, scheduleModelCostsNoMore } from "@carl/core";
import type { MemberRole, ModelSpec } from "@carl/core";
import { findModelPrice } from "@carl/metering";

export const scheduleRoleLookupError = "Couldn't check your Slack role, try again.";

export type ScheduleModelPolicy =
  | { role: "lookup_failed" }
  | { role: MemberRole; choices: readonly ModelSpec[]; defaultModel: ModelSpec };

export function canPinScheduleModel(model: ModelSpec, defaultModel: ModelSpec, isAdmin: boolean) {
  return isAdmin || scheduleModelCostsNoMore(findModelPrice(model), findModelPrice(defaultModel));
}

export function scheduleModelError(model: ModelSpec, policy: ScheduleModelPolicy) {
  if (policy.role === "lookup_failed") return scheduleRoleLookupError;
  const { choices, defaultModel, role } = policy;
  const selection = resolveScheduleModel(modelOptionValue(model), choices);
  if ("error" in selection) return selection.error;
  if (!canPinScheduleModel(model, defaultModel, role === "admin"))
    return `Ask a workspace admin to pin this model, use the workspace default (${modelOptionValue(defaultModel)}), or pick a cheaper model.`;
}
