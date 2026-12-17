import type { ModelProvider } from "@carl/core";
import type { Button } from "slack-web-api-client";
import { actions, button, context, divider, header, section } from "./blocks.js";
import { HOME_ACTIONS } from "./ids.js";
import type { AiModeHome, KeyProvider, ModelKeysHome } from "./types.js";
import type { HomeSection } from "./view.js";

/** Providers whose keys a workspace can save, in the order App Home lists them. */
export const KEY_PROVIDERS = ["anthropic", "openai", "google", "openrouter"] as const;

export const KEY_NAMES: Record<KeyProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google Gemini",
  openrouter: "OpenRouter",
};

export const providerKeySavedNotice = "Provider key saved.";

/** Where an admin makes a key for each provider. */
const KEY_LINKS: Record<KeyProvider, { readonly url: string; readonly site: string }> = {
  anthropic: { url: "https://console.anthropic.com/settings/keys", site: "Anthropic console" },
  openai: { url: "https://platform.openai.com/api-keys", site: "OpenAI platform" },
  google: { url: "https://aistudio.google.com/apikey", site: "Google AI Studio" },
  openrouter: { url: "https://openrouter.ai/settings/keys", site: "OpenRouter" },
};

/** The key that runs a provider's models, when a workspace can save one. */
export function keyNameOf(provider: ModelProvider): string | undefined {
  return provider === "bedrock" ? undefined : KEY_NAMES[provider];
}

export function keyLink(provider: KeyProvider) {
  const { url, site } = KEY_LINKS[provider];
  return `<${url}|${site}>`;
}

const plain = (text: string) => ({ type: "plain_text" as const, text });

function removeButton(provider: KeyProvider): Button {
  const name = KEY_NAMES[provider];
  const confirm: NonNullable<Button["confirm"]> = {
    title: plain("Remove this key?"),
    text: {
      type: "plain_text",
      text: `Carl stops using your ${name} key. You can add it again any time.`,
    },
    confirm: plain("Remove"),
    deny: plain("Keep it"),
    style: "danger",
  };
  return { ...button("Remove key", HOME_ACTIONS.removeKey, provider), style: "danger", confirm };
}

/**
 * One row per provider: saved keys can be replaced or removed, missing ones added, each with
 * where to get one. Only whether a key exists is shown, never any part of it. `mode` is set on
 * hosted only: on Carl's AI a saved key waits until the workspace switches to its own key.
 */
export function keyRows(
  keys: ModelKeysHome,
  isAdmin: boolean,
  mode?: AiModeHome["mode"],
): HomeSection {
  const canSave = isAdmin && keys.storage;
  const ownKeyMode = mode === "own";
  const savedText =
    mode === "credits" ? "saved, not in use until you switch to your own key" : "saved";
  const stored = keys.providers.filter(({ status }) => status === "stored").length;
  return [
    ...keys.providers.flatMap(({ provider, status }) => {
      const name = KEY_NAMES[provider];
      if (status === "stored") {
        // On its own key a workspace keeps at least one key, so it never moves to credits unseen.
        const last = ownKeyMode && stored === 1;
        return [
          section(
            canSave && last
              ? `*${name}:* saved\nSwitch to Carl's AI first to remove your last key.`
              : `*${name}:* ${savedText}`,
          ),
          ...(canSave
            ? [
                actions(
                  button("Replace key", HOME_ACTIONS.openKey, provider),
                  ...(last ? [] : [removeButton(provider)]),
                ),
              ]
            : []),
        ];
      }
      const where = canSave ? ` Get a key: ${keyLink(provider)}.` : "";
      if (status === "environment") {
        return [
          section(
            `*${name}:* from environment`,
            canSave ? button("Set key", HOME_ACTIONS.openKey, provider) : undefined,
          ),
        ];
      }
      return [
        section(
          `*${name}:* not saved.${where}`,
          canSave ? button("Add key", HOME_ACTIONS.openKey, provider) : undefined,
        ),
      ];
    }),
    ...(isAdmin && !keys.storage
      ? [context("Set `MCP_TOKEN_ENCRYPTION_KEY` to store model keys from Slack.")]
      : []),
  ];
}

/** Self-host: the keys get their own part of Home, after the model. */
export function modelKeySection(keys: ModelKeysHome, isAdmin: boolean): HomeSection {
  return [divider, header("Model keys"), ...keyRows(keys, isAdmin)];
}
