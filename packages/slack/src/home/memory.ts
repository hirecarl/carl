import { escapeSlack } from "../escape.js";
import { context, divider, header, section } from "./blocks.js";
import { HOME_ACTIONS } from "./ids.js";
import type { MemoryHome } from "./types.js";
import type { HomeSection } from "./view.js";

export const MAX_HOME_FACTS = 20;
const shortText = 150;
const channel = /^[CGD][A-Z0-9]+$/;

/** The delete button value, parsed back by the interaction handler. */
function memoryFactValue(channelId: string, id: number) {
  return `${channelId}:${String(id)}`;
}

export function memoryPreview(text: string) {
  return text.length > shortText ? `${text.slice(0, shortText - 1)}…` : text;
}

function factLine(channelId: string, id: number, text: string) {
  const where = channel.test(channelId) ? `<#${channelId}>` : escapeSlack(channelId);
  return `*${String(id)}.* ${where} · ${escapeSlack(memoryPreview(text))}`;
}

/** `maxBlocks` is the room left in the view; facts are dropped first to fit. */
export function memorySection(
  { facts, total }: MemoryHome,
  isAdmin: boolean,
  maxBlocks = Number.POSITIVE_INFINITY,
): HomeSection {
  // divider, header and the "showing" context line
  const room = Math.max(0, Math.min(MAX_HOME_FACTS, maxBlocks - 3));
  const shown = facts.slice(0, room);
  const rows = shown.map(({ id, channelId, text }) =>
    section(
      factLine(channelId, id, text),
      isAdmin
        ? {
            type: "button",
            text: { type: "plain_text", text: "Delete" },
            action_id: HOME_ACTIONS.deleteMemory,
            value: memoryFactValue(channelId, id),
            style: "danger",
            confirm: {
              title: { type: "plain_text", text: "Delete this fact?" },
              text: { type: "plain_text", text: "Carl will stop using it in that channel." },
              confirm: { type: "plain_text", text: "Delete" },
              deny: { type: "plain_text", text: "Keep" },
              style: "danger",
            },
          }
        : undefined,
    ),
  );
  let note = "Members save facts with `@Carl remember` in a channel.";
  if (total === 0) note = "No saved channel facts yet. " + note;
  else if (shown.length < total) {
    note = `Showing ${String(shown.length)} of ${String(total)} facts.`;
  }
  return [divider, header("Channel memory"), ...rows, context(note)];
}
