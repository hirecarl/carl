import type { AnyMessageBlock } from "slack-web-api-client";
import type { MemberId } from "@carl/core";
import { escapeSlack } from "./escape.js";

export const QUESTION_ACTIONS = Object.freeze({ prefix: "question:" });

interface QuestionCard {
  readonly question: string;
  readonly options: readonly string[];
}

// The question and options are model-written, so they are only ever shown as plain text.
const plain = (text: string) => ({ type: "plain_text" as const, text });
const asked = (question: string): AnyMessageBlock => ({ type: "section", text: plain(question) });

/** The question with one button per option. `value` identifies the stored question. */
export function questionMessage({ question, options }: QuestionCard, value: string) {
  const blocks: AnyMessageBlock[] = [
    asked(question),
    {
      type: "actions",
      elements: options.map((option, index) => ({
        type: "button",
        text: plain(option),
        action_id: `${QUESTION_ACTIONS.prefix}${String(index)}`,
        value,
      })),
    },
  ];
  // The fallback is what Carl reads back from the thread later.
  return { text: escapeSlack(`${question}\nOptions: ${options.join(" | ")}`), blocks };
}

/** Replaces the buttons with the member's choice, or just removes them. */
export function answeredMessage(question: string, member: MemberId, chosen?: string) {
  const blocks: AnyMessageBlock[] = [
    asked(question),
    ...(chosen === undefined
      ? []
      : [
          {
            type: "context" as const,
            elements: [{ type: "mrkdwn" as const, text: `<@${member}> chose:` }, plain(chosen)],
          },
        ]),
  ];
  const text = chosen === undefined ? question : `${question}\nChosen: ${chosen}`;
  return { text: escapeSlack(text), blocks };
}
