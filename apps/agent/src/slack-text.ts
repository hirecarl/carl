import { escapeSlack } from "@carl/slack";

export function shortSchedulePrompt(prompt: string) {
  const text = prompt.replace(/\s+/g, " ");
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

export function shortSlackPrompt(prompt: string) {
  return escapeSlack(shortSchedulePrompt(prompt));
}
