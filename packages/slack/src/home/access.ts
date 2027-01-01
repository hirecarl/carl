import type { ModalView } from "slack-web-api-client";
import { context, divider, header, section } from "./blocks.js";
import { HOME_ACTIONS, HOME_INPUTS, HOME_MODALS } from "./ids.js";
import type { WhoMayUseHome } from "./types.js";
import type { HomeSection } from "./view.js";

/** Slack lets a member picker keep at most this many. */
const maxChosen = 100;
const plain = (text: string) => ({ type: "plain_text" as const, text });
const option = (value: "everyone" | "chosen", text: string) => ({ value, text: plain(text) });
const options = {
  everyone: option("everyone", "Everyone in this workspace"),
  chosen: option("chosen", "Only chosen members"),
};
const note =
  "Admins can always use Carl. Guests and people from other companies can't use Carl at all.";

/** Admins only: who may use Carl (ADR 0058). */
export function accessSection({ chosen }: WhoMayUseHome): HomeSection {
  const body =
    chosen === null
      ? options.everyone.text.text
      : chosen.length
        ? `Admins and ${chosen.map((id) => `<@${id}>`).join(", ")}`
        : "Admins only";
  return [
    divider,
    header("Who can use Carl"),
    section(body, {
      type: "button",
      text: plain("Change"),
      action_id: HOME_ACTIONS.openAccess,
    }),
    context(note),
  ];
}

export function accessModal({ chosen }: Pick<WhoMayUseHome, "chosen">): ModalView {
  return {
    type: "modal",
    callback_id: HOME_MODALS.access,
    title: plain("Who can use Carl"),
    submit: plain("Save"),
    close: plain("Cancel"),
    blocks: [
      {
        type: "input",
        block_id: HOME_INPUTS.access,
        label: plain("Who can use Carl"),
        element: {
          type: "radio_buttons",
          action_id: HOME_INPUTS.access,
          options: [options.everyone, options.chosen],
          initial_option: chosen === null ? options.everyone : options.chosen,
        },
      },
      {
        type: "input",
        block_id: HOME_INPUTS.chosen,
        optional: true,
        label: plain("Chosen members"),
        hint: plain("Used with “Only chosen members”. Admins don't need to be listed."),
        element: {
          type: "multi_users_select",
          action_id: HOME_INPUTS.chosen,
          max_selected_items: maxChosen,
          ...(chosen?.length ? { initial_users: [...chosen] } : {}),
        },
      },
    ],
  };
}
