import { resolveScheduleModel } from "@carl/core";
import type { MemberRoleLookup, ModelSpec } from "@carl/core";
import { findModelPrice } from "@carl/metering";
import { sameModel } from "./model-choices.js";
import { canChooseModel, modelPriceError, modelRoleLookupError } from "./model-policy.js";

export const replyModelHelp =
  "Start your request with `fast:`, `deep:`, or `model=provider:id` to choose the model for one reply.";

export function parseReplyModel(text: string) {
  const request = text.trim().replace(/^<@[A-Z0-9_]+>\s*/i, "");
  const match = /^(fast:|deep:|model=)(\S*)(?=\s|$)/i.exec(request);
  if (!match) return;
  const [prefix, command, value = ""] = match;
  const kind = command?.toLowerCase();
  if (kind !== "model=" && value) return;
  return { kind, value, text: request.slice(prefix.length).trimStart() };
}

function priceExtreme(choices: readonly ModelSpec[], fast: boolean) {
  let selected: ModelSpec | undefined;
  let best = fast ? Infinity : -Infinity;
  for (const choice of choices) {
    const price = findModelPrice(choice);
    if (!price) continue;
    // Compare uncached input and output at equal token counts.
    const score = price.input + price.output;
    if (fast ? score < best : score > best) {
      best = score;
      selected = choice;
    }
  }
  return selected;
}

export async function chooseReplyModel(
  request: NonNullable<ReturnType<typeof parseReplyModel>>,
  choices: readonly ModelSpec[],
  defaultModel: ModelSpec,
  lookupRole: () => Promise<MemberRoleLookup>,
): Promise<{ model: ModelSpec; note?: string } | { error: string }> {
  if (!request.text || (request.kind === "model=" && !request.value))
    return { error: replyModelHelp };
  if (request.kind === "fast:") {
    const allowed = choices.filter((choice) => canChooseModel(choice, defaultModel, false));
    return { model: priceExtreme(allowed, true) ?? defaultModel };
  }
  const exact =
    request.kind === "model=" ? resolveScheduleModel(request.value, choices) : undefined;
  if (exact && "error" in exact) return exact;
  const role = await lookupRole();
  if (role === "lookup_failed") return { error: modelRoleLookupError };
  if (role === "ineligible") return { error: "Only full workspace members can choose a model." };
  if (exact) {
    const error = modelPriceError(exact.model, defaultModel, role);
    return error ? { error } : exact;
  }

  const allowed = choices.filter((choice) =>
    canChooseModel(choice, defaultModel, role === "admin"),
  );
  const model = priceExtreme(allowed, false) ?? defaultModel;
  const costliest = priceExtreme([defaultModel, ...choices], false);
  if (
    role === "member" &&
    sameModel(model, defaultModel) &&
    costliest &&
    !sameModel(costliest, defaultModel)
  ) {
    return {
      model,
      note: "I'm using the workspace default for this reply. A workspace admin can pick a larger model.",
    };
  }
  return { model };
}
