import { brandLimits } from "@carl/core";
import type { ModalView } from "slack-web-api-client";
import { escapeSlack } from "../escape.js";
import { context, divider, header, section } from "./blocks.js";
import { HOME_ACTIONS, HOME_INPUTS, HOME_MODALS } from "./ids.js";
import type { BrandHome } from "./types.js";
import type { HomeSection } from "./view.js";

const plain = (text: string) => ({ type: "plain_text" as const, text });

/** Self-host admins only: the text of the brand kit (ADR 0061). */
export function brandSection({ colors, font, tone, logo }: BrandHome): HomeSection {
  const lines = [
    ...(colors.length ? [`Colours: ${colors.join(", ")}`] : []),
    ...(font ? [`Font: ${escapeSlack(font)}`] : []),
    ...(tone ? [`Tone: ${escapeSlack(tone)}`] : []),
    ...(logo ? ["Logo: saved"] : []),
  ];
  return [
    divider,
    header("Brand kit"),
    section(lines.join("\n") || "_No brand kit yet._", {
      type: "button",
      text: plain(lines.length ? "Edit" : "Add"),
      action_id: HOME_ACTIONS.openBrand,
    }),
    context("Carl uses it for the documents, decks, PDFs, charts and images he makes."),
  ];
}

function input(id: string, label: string, hint: string, value: string, max: number) {
  return {
    type: "input" as const,
    block_id: id,
    optional: true,
    label: plain(label),
    hint: plain(hint),
    element: {
      type: "plain_text_input" as const,
      action_id: id,
      max_length: max,
      ...(value && { initial_value: value }),
    },
  };
}

/** Saving keeps a logo that is already there: uploading one needs the web dashboard. */
export function brandModal({ colors, font, tone }: Omit<BrandHome, "logo">): ModalView {
  return {
    type: "modal",
    callback_id: HOME_MODALS.brand,
    title: plain("Brand kit"),
    submit: plain("Save"),
    close: plain("Cancel"),
    blocks: [
      input(
        HOME_INPUTS.brandColors,
        "Colours",
        `Up to ${String(brandLimits.colors)} hex codes, like #0a2540, #ff5500.`,
        colors.join(", "),
        100,
      ),
      input(
        HOME_INPUTS.brandFont,
        "Font",
        "For Word and PowerPoint files, like Inter.",
        font,
        brandLimits.font,
      ),
      input(
        HOME_INPUTS.brandTone,
        "Tone",
        "A short note, like: plain and friendly.",
        tone,
        brandLimits.tone,
      ),
    ],
  };
}
