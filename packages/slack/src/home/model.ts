import { modelOptionValue } from "@carl/core";
import type { ModelProvider, ModelSpec } from "@carl/core";
import type { PlainTextOption, StaticSelect } from "slack-web-api-client";
import { escapeSlack } from "../escape.js";
import { divider, header, section } from "./blocks.js";
import { HOME_ACTIONS } from "./ids.js";
import { keyNameOf } from "./keys.js";
import type { ModelHome, ModelOption } from "./types.js";
import type { HomeSection } from "./view.js";

/** Who runs the model, as admins see it next to the model's name. */
const providerName: Record<ModelProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  openrouter: "OpenRouter",
  bedrock: "Amazon Bedrock",
};

/** Words kept as written, or spelled as their makers spell them. */
const spelled: Record<string, string> = { gpt: "GPT", it: "IT" };

/**
 * A readable name from a model ID: `claude-sonnet-5-5` and `anthropic/claude-sonnet-5.5` both
 * read Claude Sonnet 5.5, `gpt-6.1-sol` reads GPT-6.1 Sol.
 */
export function modelName({ id }: ModelSpec): string {
  const base = id
    .slice(id.lastIndexOf("/") + 1)
    .replace(/^(?:global|us|eu|apac)\.anthropic\./, "")
    .replace(/^anthropic\./, "");
  const free = base.endsWith(":free");
  const words: string[] = [];
  for (const word of base.replace(/:free$/, "").split("-")) {
    const previous = words.at(-1);
    // Version parts arrive split by hyphens (5-5); they read as one number (5.5).
    if (/^\d+$/.test(word) && previous !== undefined && /^\d+(?:\.\d+)*$/.test(previous)) {
      words[words.length - 1] = `${previous}.${word}`;
    } else if (/^\d+b$/i.test(word) || /^a\d+b$/i.test(word)) {
      words.push(word.toUpperCase());
    } else {
      words.push(spelled[word] ?? `${word.charAt(0).toUpperCase()}${word.slice(1)}`);
    }
  }
  const name = words.join(" ").replace(/^GPT (\d)/, "GPT-$1");
  return free ? `${name} (free)` : name;
}

function fit(text: string) {
  return text.length > 75 ? `${text.slice(0, 74)}…` : text;
}

/** Whole dollars stay whole ($12); anything else shows cents ($2.40, $0.12). */
function perMillion(microUsd: number) {
  const dollars = microUsd / 1_000_000;
  return Number.isInteger(dollars) ? `$${String(dollars)}` : `$${dollars.toFixed(2)}`;
}

function option(spec: ModelOption, ownKeys: boolean): PlainTextOption {
  const description = spec.price
    ? `${perMillion(spec.price.input)} in, ${perMillion(spec.price.output)} out per million tokens`
    : ownKeys && keyNameOf(spec.provider)
      ? `Uses your ${keyNameOf(spec.provider) ?? ""} key`
      : undefined;
  return {
    text: { type: "plain_text", text: fit(`${modelName(spec)} · ${providerName[spec.provider]}`) },
    value: modelOptionValue(spec),
    ...(description && { description: { type: "plain_text", text: fit(description) } }),
  };
}

/** One group per provider, in the order the models come, so admins see which key runs what. */
function groups(
  options: readonly ModelOption[],
  ownKeys: boolean,
): NonNullable<StaticSelect["option_groups"]> {
  const byProvider = new Map<ModelProvider, PlainTextOption[]>();
  for (const spec of options.slice(0, 100)) {
    const list = byProvider.get(spec.provider) ?? [];
    list.push(option(spec, ownKeys));
    byProvider.set(spec.provider, list);
  }
  return [...byProvider].map(([provider, list]) => ({
    label: {
      type: "plain_text",
      text:
        ownKeys && keyNameOf(provider)
          ? `Your ${providerName[provider]} key`
          : providerName[provider],
    },
    options: list,
  }));
}

/** Where the model came from. Hosted Carl has no deployment of its own to speak of. */
function modelSource(source: ModelHome["source"], hosted: boolean) {
  if (source === "workspace") return "Chosen by a workspace admin in App Home.";
  if (source === "default") return "Chosen by Carl for your key. An admin can pick another.";
  return hosted
    ? "Chosen by Carl. An admin can pick another."
    : "From this deployment's configuration.";
}

/** What the current model costs on Carl's AI, or which of the workspace's keys runs it. */
function costLine(model: ModelHome, ownKeys: boolean) {
  const { current, options, feeBps } = model;
  const priced = options.find(
    ({ provider, id }) => provider === current.provider && id === current.id,
  )?.price;
  if (priced && feeBps !== undefined) {
    return (
      `On Carl's AI it costs ${perMillion(priced.input)} per million input tokens and ` +
      `${perMillion(priced.output)} per million output tokens, our ${String(feeBps / 100)}% included.`
    );
  }
  const key = keyNameOf(current.provider);
  if (ownKeys && key) return `Runs on your ${key} key.`;
  return undefined;
}

/**
 * `ownKeys` is true when models run on the workspace's own keys: self-host, or a hosted
 * workspace on its own key. Every block is a section so nothing sits tight.
 */
export function modelSection(
  model: ModelHome,
  isAdmin: boolean,
  ownKeys: boolean,
  hosted = false,
): HomeSection {
  const { current, source, options } = model;
  const text = `*Default model:* ${escapeSlack(modelName(current))} · ${providerName[current.provider]}`;
  const selectable = isAdmin && options.length > 0;
  const initial = options.find(
    ({ provider, id }) => provider === current.provider && id === current.id,
  );
  const cost = costLine(model, ownKeys);
  return [
    divider,
    header("Model"),
    section(
      text,
      selectable
        ? {
            type: "static_select",
            action_id: HOME_ACTIONS.selectModel,
            placeholder: { type: "plain_text", text: "Choose a model" },
            option_groups: groups(options, ownKeys),
            ...(initial && { initial_option: option(initial, ownKeys) }),
          }
        : undefined,
    ),
    section([cost, modelSource(source, hosted)].filter(Boolean).join("\n")),
  ];
}
