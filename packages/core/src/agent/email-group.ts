import { z } from "zod";

/** ADR 0049: one approval covers at most this many emails. */
export const maxEmailCopies = 10;

const recipients = z.array(z.string()).optional();
/**
 * The arguments a grouped email may have, verified against Gmail's `send_message` and
 * `create_draft`. Strict: a call with anything else, such as attachments or a draft ID, is asked
 * about on its own.
 */
const email = z.strictObject({
  to: recipients,
  cc: recipients,
  bcc: recipients,
  subject: z.string(),
  body: z.string().optional(),
  htmlBody: z.string().optional(),
});
export type EmailArguments = z.output<typeof email>;

type Arguments = Record<string, z.core.util.JSONType>;

/** The parts of a pending call that grouping reads. */
interface Call {
  readonly kind: "carl" | "mcp";
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: Arguments;
  readonly connectionId?: string;
  readonly preset?: string | undefined;
  readonly copies?:
    readonly { readonly toolCallId: string; readonly args: Arguments }[] | undefined;
}

/** The call's email when it can be part of a group. */
export function groupableEmail(call: Call): EmailArguments | undefined {
  if (call.kind !== "mcp" || call.preset !== "gmail") return;
  if (call.tool !== "send_message" && call.tool !== "create_draft") return;
  const parsed = email.safeParse(call.args).data;
  if (!parsed) return;
  const { to = [], cc = [], bcc = [], body, htmlBody } = parsed;
  if (to.length + cc.length + bcc.length === 0 || (body ?? htmlBody) === undefined) return;
  return parsed;
}

/** Every call one approval covers, the first one first. */
export function approvedCalls(call: Call) {
  const { toolCallId, args, copies = [] } = call;
  return [{ toolCallId, args }, ...copies];
}

function canonical(args: Arguments) {
  return JSON.stringify(Object.entries(args).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Whether `next` is a separate copy of the held email: the same connection, tool and subject.
 * Recipients and bodies may differ, because the card shows each one.
 */
export function isEmailCopy(held: Call, next: Call) {
  if (held.kind !== "mcp" || next.kind !== "mcp") return false;
  if (held.connectionId !== next.connectionId || held.tool !== next.tool) return false;
  const first = groupableEmail(held);
  return first !== undefined && groupableEmail(next)?.subject === first.subject;
}

export function isRepeatedCall(held: Call, next: Call) {
  if (held.kind !== "mcp") return false;
  return approvedCalls(held).some(({ args }) => canonical(args) === canonical(next.args));
}
