import type { ModalView } from "slack-web-api-client";
import { escapeSlack } from "../escape.js";
import { HOME_INPUTS, HOME_MODALS } from "./ids.js";
import { KEY_NAMES, KEY_PROVIDERS, keyLink } from "./keys.js";
import type { KeyProvider } from "./types.js";

const plain = (text: string) => ({ type: "plain_text" as const, text });
const amountHint = plain("Dollars, such as 20 or 12.50, up to $100,000. Type none to remove it.");

function modal(title: string, callbackId: string, blocks: ModalView["blocks"], metadata = "") {
  return {
    type: "modal",
    callback_id: callbackId,
    title: plain(title),
    submit: plain("Save"),
    close: plain("Cancel"),
    private_metadata: metadata,
    blocks,
  } satisfies ModalView;
}

function amountInput(label: string): ModalView["blocks"][number] {
  return {
    type: "input",
    block_id: HOME_INPUTS.amount,
    label: plain(label),
    hint: amountHint,
    element: { type: "plain_text_input", action_id: HOME_INPUTS.amount, max_length: 12 },
  };
}

const keyPrefix = {
  anthropic: "sk-ant-",
  openai: "sk-",
  google: "AIza",
  openrouter: "sk-or-",
} as const;

/** What the key modal carries in `private_metadata`: its provider and whether to switch after. */
export interface KeyModalMetadata {
  /** Unset when the admin picks the provider in the modal. */
  readonly provider: string | undefined;
  /** Switch the organization to its own key once the key is saved. */
  readonly switchToOwn: boolean;
}

const ownSuffix = "|own";

export function readKeyModalMetadata(metadata: string): KeyModalMetadata {
  const switchToOwn = metadata.endsWith(ownSuffix);
  const provider = switchToOwn ? metadata.slice(0, -ownSuffix.length) : metadata;
  return { provider: provider === "" ? undefined : provider, switchToOwn };
}

const providerOption = (provider: KeyProvider) => ({
  text: plain(KEY_NAMES[provider]),
  value: provider,
});

const keyInput = (hint: string): ModalView["blocks"][number] => ({
  type: "input",
  block_id: HOME_INPUTS.key,
  label: plain("API key"),
  hint: plain(hint),
  element: {
    type: "plain_text_input",
    action_id: HOME_INPUTS.key,
    min_length: 20,
    max_length: 512,
  },
});

const section = (text: string): ModalView["blocks"][number] => ({
  type: "section",
  text: { type: "mrkdwn", text },
});

/**
 * Adds or replaces a key. Without a provider the admin picks one here: that is the step
 * App Home opens when someone picks their own key before saving any. With `switchToOwn`, saving
 * the key also switches the organization to it.
 */
export function modelKeyModal(provider?: KeyProvider, switchToOwn = false): ModalView {
  const metadata = `${provider ?? ""}${switchToOwn ? ownSuffix : ""}`;
  const intro = switchToOwn
    ? [section("Save a key and Carl switches to your own key right away.")]
    : [];
  if (provider === undefined) {
    return modal(
      "Add a key",
      HOME_MODALS.key,
      [
        ...intro,
        {
          type: "input",
          block_id: HOME_INPUTS.provider,
          label: plain("Provider"),
          element: {
            type: "static_select",
            action_id: HOME_INPUTS.provider,
            options: KEY_PROVIDERS.map(providerOption),
            initial_option: providerOption("anthropic"),
          },
        },
        keyInput("Carl checks it with the provider, encrypts it and never shows it again."),
        section(`*Where to get a key:* ${KEY_PROVIDERS.map(keyLink).join(", ")}.`),
      ],
      metadata,
    );
  }
  const name = KEY_NAMES[provider];
  return modal(
    `${name} key`,
    HOME_MODALS.key,
    [
      ...intro,
      keyInput(
        `Starts with ${keyPrefix[provider]}. Carl checks it with ${name}, encrypts it and never shows it again.`,
      ),
      section(`Get a key: ${keyLink(provider)}.`),
    ],
    metadata,
  );
}

export function memberLimitModal(): ModalView {
  return modal("Member limit", HOME_MODALS.limit, [
    {
      type: "input",
      block_id: HOME_INPUTS.member,
      label: plain("Member"),
      element: { type: "users_select", action_id: HOME_INPUTS.member },
    },
    amountInput("Monthly limit"),
  ]);
}

export function ownOAuthAppModal(redirectUrl: string): ModalView {
  const everyone = { text: plain("Whole workspace"), value: "workspace" };
  const input = (id: string, label: string, maxLength: number, optional = false) =>
    ({
      type: "input",
      block_id: id,
      label: plain(label),
      optional,
      element: { type: "plain_text_input", action_id: id, max_length: maxLength },
    }) satisfies ModalView["blocks"][number];
  return {
    ...modal("Your own OAuth app", HOME_MODALS.ownOAuthApp, [
      section(`Register this redirect URL with your provider.\n\`${escapeSlack(redirectUrl)}\``),
      input(HOME_INPUTS.mcpUrl, "MCP server URL", 2048),
      input(HOME_INPUTS.clientId, "Client ID", 512),
      {
        ...input(
          HOME_INPUTS.clientSecret,
          "Client secret (optional for public clients)",
          3000,
          true,
        ),
        hint: plain("Slack shows the secret as you type. The hosted dashboard masks it."),
      },
      input(HOME_INPUTS.scopes, "Scopes (separated by spaces)", 2048, true),
      {
        type: "input",
        block_id: HOME_INPUTS.mcpVisibility,
        label: plain("Who can use this connection"),
        element: {
          type: "static_select",
          action_id: HOME_INPUTS.mcpVisibility,
          options: [everyone, { text: plain("Only me"), value: "private" }],
          initial_option: everyone,
        },
      },
    ]),
    submit: plain("Save and connect"),
  };
}

export function defaultLimitModal(): ModalView {
  return modal("Default member limit", HOME_MODALS.defaultLimit, [
    amountInput("Monthly limit for members without their own"),
  ]);
}

/** A message with nothing to enter: Slack still needs a modal to show it from a button click. */
export function noticeModal(title: string, text: string): ModalView {
  return {
    type: "modal",
    title: plain(title),
    close: plain("Close"),
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  };
}

/** After a key is saved on Carl's AI: the key does nothing until the workspace switches to it. */
export function switchToOwnKeyModal(): ModalView {
  return {
    ...modal("Your own key", HOME_MODALS.switchToOwn, [
      section("*Key saved.* Switch to your own key to use it?"),
    ]),
    submit: plain("Switch to my key"),
    close: plain("Not now"),
  };
}
