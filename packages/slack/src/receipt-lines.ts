import { modelOptionValue } from "@carl/core";
import type { MicroUsd, TaskReceipt } from "@carl/core";

/** Hundredths of a cent: receipts show dollars to four places, so a task of a cent still adds up. */
const unit = 100;
const units = (amount: MicroUsd) => Math.round(amount / unit);

/** Dollars from a unit count: at least two places, up to four (`$0.01`, `$0.0123`, `$1.50`). */
function dollars(count: number): string {
  const whole = Math.floor(count / 10_000);
  const fraction = String(count % 10_000)
    .padStart(4, "0")
    .replace(/0{1,2}$/, "");
  return `$${String(whole)}.${fraction}`;
}

const count = (tokens: number) => tokens.toLocaleString("en-US");

export interface Line {
  readonly label: string;
  readonly value: string;
}

/** The receipt's lines, each rounded on its own so the total is exactly their sum. */
export function receiptLines(receipt: TaskReceipt): { lines: Line[]; total: Line } {
  const { ownKey, usedSandbox, feeBps } = receipt;
  const priced = [
    ...(ownKey ? [] : [{ label: "Model", count: units(receipt.model) }]),
    // On the workspace's own key server time is free while the plan is paid, and billed if not.
    ...(usedSandbox && (!ownKey || receipt.sandbox > 0)
      ? [{ label: "Server time", count: units(receipt.sandbox) }]
      : []),
    ...(receipt.tools > 0 ? [{ label: "Paid tools", count: units(receipt.tools) }] : []),
  ];
  const fee = units(receipt.fee);
  const showFee = fee > 0 || (!ownKey && priced.length > 0);
  const counted = showFee
    ? [...priced, { label: `Carl ${String(feeBps / 100)}%`, count: fee }]
    : priced;
  const { tokens } = receipt;
  const lines = [
    ...(receipt.models?.length
      ? [{ label: "Models used", value: receipt.models.map(modelOptionValue).join(", ") }]
      : []),
    ...(ownKey ? [{ label: "Model", value: "your key" }] : []),
    // On its own key the workspace pays its provider, so the tokens let it match that bill.
    ...(ownKey && tokens
      ? [{ label: "Tokens", value: `${count(tokens.input)} in, ${count(tokens.output)} out` }]
      : []),
    ...(ownKey && usedSandbox && receipt.sandbox === 0
      ? [{ label: "Server time", value: "included" }]
      : []),
    ...counted.map(({ label, count }) => ({ label, value: dollars(count) })),
  ];
  const total = counted.reduce((sum, { count }) => sum + count, 0);
  return {
    lines,
    total: { label: receipt.pending ? "Total so far" : "Total", value: dollars(total) },
  };
}

/** The private message sent to the member who asked, never posted in the shared thread. */
export function receiptText(receipt: TaskReceipt): string {
  const { lines, total } = receiptLines(receipt);
  return [
    receipt.pending
      ? "*Receipt so far.* A charge is still settling, so the total may grow. Only you can see this."
      : "*Receipt for this task.* Only you can see this.",
    ...lines.map(({ label, value }) => `${label}: ${value}`),
    `*${total.label}: ${total.value}*`,
  ].join("\n");
}

/** One line for App Home's receipt list. */
export function receiptSummary(receipt: TaskReceipt): string {
  const { lines, total } = receiptLines(receipt);
  return [
    ...lines.map(({ label, value }) => `${label} ${value}`),
    `*${total.label} ${total.value}*`,
  ].join(" · ");
}
