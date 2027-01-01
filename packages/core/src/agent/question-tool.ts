import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import type { ToolGate } from "./approval.js";
import { toolsEstimate } from "./tool-estimate.js";

/** One choice Carl offers with buttons. Slack cuts button text at 75 characters. */
export const question = z.object({
  question: z.string().trim().min(1).max(300),
  options: z.array(z.string().trim().min(1).max(75)).min(2).max(4),
});
export type Question = z.output<typeof question>;

/** Posts the question with its buttons and keeps it until the member answers. */
export interface QuestionAsker {
  ask(question: Question): Promise<void>;
}

// Kept short: every task with buttons pays for it.
const descriptions = {
  ask_member:
    "Ask the member to pick one option with buttons. Ends your turn; they can also type. Never use it for approval.",
};
const inputs = { ask_member: question };
const estimate = toolsEstimate(descriptions, inputs);

/** The question in plain text, for where buttons can't be shown. */
export function questionText({ question: text, options }: Question) {
  return `${text}\nOptions: ${options.join(" | ")}`;
}

/** The ask_member tool for one task. The question is posted after the reply, not by the tool. */
export function taskQuestion(asker: QuestionAsker | undefined, gate: ToolGate) {
  let held: Question | undefined;
  const tools: ToolSet = asker
    ? {
        ask_member: tool({
          description: descriptions.ask_member,
          inputSchema: inputs.ask_member,
          execute: (input) => {
            if (gate.pending) return "An approval is waiting, so ask after it is decided.";
            held ??= input;
            return "Asked. End your turn without repeating the question.";
          },
        }),
      }
    : {};
  return {
    tools,
    estimate: asker ? estimate : "",
    get held() {
      return held;
    },
    async post() {
      if (held) await asker?.ask(held);
    },
  };
}
