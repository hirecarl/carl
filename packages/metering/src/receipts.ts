import { microUsd, modelOptionValue } from "@carl/core";
import type { LedgerEntry, MicroUsd, ModelSpec, SpendKind, TaskReceipt } from "@carl/core";
import { applyFee } from "./cost.js";

/**
 * Splits a charge that already carries the fee into the cost and the fee. The hosted gate
 * charges `cost + applyFee(cost)`, so this finds the cost that adds up to the charge.
 */
export function splitFee(charged: MicroUsd, feeBps: number): { cost: MicroUsd; fee: MicroUsd } {
  const guess = Math.floor((charged * 10_000) / (10_000 + feeBps));
  const cost = [guess, guess + 1].find((candidate) => {
    return candidate + applyFee(microUsd(candidate), feeBps) === charged;
  });
  const exact = microUsd(cost ?? guess);
  return { cost: exact, fee: microUsd(charged - exact) };
}

const kinds: readonly SpendKind[] = ["model", "sandbox", "tool"];

/**
 * A task's receipt from its ledger rows, or undefined when nothing has settled yet. Charges are
 * the fee-inclusive amounts the gate settled; the fee line is whatever sits above the costs, so
 * the lines always add up to the total. A model hold of zero means the workspace's own key paid.
 */
export function buildReceipt(
  entries: readonly LedgerEntry[],
  feeBps: number,
): TaskReceipt | undefined {
  const charged = new Map<SpendKind, number>();
  const holds = new Map<SpendKind, number[]>();
  const open = new Set<string>();
  const models = new Map<string, ModelSpec>();
  let latest: { taskId: TaskReceipt["taskId"]; at: number } | undefined;
  let tokens: { input: number; output: number } | undefined;
  for (const entry of entries) {
    if (!("spendKind" in entry)) continue;
    if (entry.kind === "reserve") open.add(entry.reservationId);
    else open.delete(entry.reservationId);
    if (entry.kind === "reserve") {
      holds.set(entry.spendKind, [...(holds.get(entry.spendKind) ?? []), entry.amount]);
    } else if (entry.kind === "settle") {
      charged.set(entry.spendKind, (charged.get(entry.spendKind) ?? 0) + entry.amount);
      if (entry.modelSpec) models.set(modelOptionValue(entry.modelSpec), entry.modelSpec);
      if (entry.tokens) {
        tokens = {
          input: (tokens?.input ?? 0) + entry.tokens.input,
          output: (tokens?.output ?? 0) + entry.tokens.output,
        };
      }
      latest = { taskId: entry.taskId, at: Math.max(latest?.at ?? 0, entry.createdAt) };
    }
  }
  if (!latest) return;

  const costs = new Map<SpendKind, MicroUsd>();
  for (const kind of kinds) {
    costs.set(kind, splitFee(microUsd(charged.get(kind) ?? 0), feeBps).cost);
  }
  const total = microUsd([...charged.values()].reduce((sum, amount) => sum + amount, 0));
  const modelHolds = holds.get("model") ?? [];
  const cost = (kind: SpendKind) => costs.get(kind) ?? microUsd(0);
  const costTotal = kinds.reduce((sum, kind) => sum + cost(kind), 0);
  return {
    taskId: latest.taskId,
    at: latest.at,
    ownKey: modelHolds.length > 0 && modelHolds.every((amount) => amount === 0),
    usedSandbox: holds.has("sandbox"),
    model: cost("model"),
    ...(models.size > 0 && { models: [...models.values()] }),
    sandbox: cost("sandbox"),
    tools: cost("tool"),
    fee: microUsd(total - costTotal),
    total,
    feeBps,
    pending: open.size > 0,
    ...(tokens && { tokens }),
  };
}
