import { WORKSPACE_INSTRUCTIONS_LIMIT } from "@carl/core";
import type { ModalView } from "slack-web-api-client";
import { escapeSlack } from "../escape.js";
import { context, divider, header, section } from "./blocks.js";
import { HOME_ACTIONS, HOME_INPUTS, HOME_MODALS } from "./ids.js";
import type { HomeSection } from "./view.js";

/** Home shows the start of long instructions; the editor shows them in full. */
const preview = 600;
const plain = (text: string) => ({ type: "plain_text" as const, text });

const about =
  "Carl follows these in every reply, for everyone in this workspace. Use them for tone, format, language and how your team works.";

export function instructionsPreview(instructions: string | undefined) {
  const text = instructions?.trim();
  return text && text.length > preview ? `${text.slice(0, preview - 1)}…` : text;
}

export function instructionsSection(
  instructions: string | undefined,
  isAdmin: boolean,
): HomeSection {
  const shown = instructionsPreview(instructions);
  const body = shown ? `>${escapeSlack(shown).replaceAll("\n", "\n>")}` : "_No instructions yet._";
  const edit = isAdmin
    ? ({
        type: "button",
        text: plain(shown ? "Edit" : "Add"),
        action_id: HOME_ACTIONS.openInstructions,
      } as const)
    : undefined;
  const note = isAdmin ? about : `${about} Workspace admins can change them.`;
  return [divider, header("Workspace instructions"), section(body, edit), context(note)];
}

export function instructionsModal(current: string | undefined): ModalView {
  return {
    type: "modal",
    callback_id: HOME_MODALS.instructions,
    title: plain("Workspace instructions"),
    submit: plain("Save"),
    close: plain("Cancel"),
    blocks: [
      {
        type: "input",
        block_id: HOME_INPUTS.instructions,
        optional: true,
        label: plain("Instructions Carl always follows"),
        hint: plain(
          `For example: "Reply in British English." or "Keep summaries to 5 bullets." Up to ${String(WORKSPACE_INSTRUCTIONS_LIMIT)} characters. Leave empty to remove them.`,
        ),
        element: {
          type: "plain_text_input",
          action_id: HOME_INPUTS.instructions,
          multiline: true,
          max_length: WORKSPACE_INSTRUCTIONS_LIMIT,
          ...(current ? { initial_value: current } : {}),
        },
      },
    ],
  };
}
