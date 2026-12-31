import type { MediaServices, ModelProvider } from "@carl/core";
import { quoteMediaCost } from "@carl/metering";
import { googleImages, googleSpeech } from "./google.js";
import { openaiImages } from "./openai.js";

export interface MediaKeys {
  readonly google?: string | undefined;
  readonly openai?: string | undefined;
}

/** Who can add the missing key, which decides what the model tells the member. */
export type MediaSetup = "selfhost" | "own-key" | "hosted";

const fixes: Record<MediaSetup, (keys: string) => string> = {
  selfhost: (keys) => `an admin can add ${keys} key in Carl's App Home or the environment`,
  "own-key": (keys) =>
    `this workspace runs on its own AI key, so an admin needs to add ${keys} key in Carl's App Home, or switch to Carl's AI`,
  hosted: () => "this isn't set up on this Carl yet",
};

/**
 * The media models a task can use with these keys (ADR 0053). Data goes to the provider that
 * already runs the chat model when it can do the job, else to Google, else to OpenAI. Anthropic,
 * Bedrock and OpenRouter keys can't make images or speech here.
 */
export function mediaServices(
  keys: MediaKeys,
  chat: ModelProvider,
  setup: MediaSetup,
  fetcher?: typeof fetch,
): MediaServices {
  const image = {
    google: keys.google ? googleImages(keys.google, fetcher) : undefined,
    openai: keys.openai ? openaiImages(keys.openai, fetcher) : undefined,
  };
  const preferred = chat === "openai" ? image.openai : undefined;
  const chosen = preferred ?? image.google ?? image.openai;
  // OpenAI's speech endpoint shuts down on 2027-01-06, so only Google speaks.
  const speech = keys.google ? googleSpeech(keys.google, fetcher) : undefined;
  const unavailable = [
    ...(chosen
      ? []
      : [`Making or editing images is off here: ${fixes[setup]("a Google or OpenAI")}.`]),
    ...(speech ? [] : [`Spoken audio is off here: ${fixes[setup]("a Google")}.`]),
  ];
  return {
    image: chosen,
    speech,
    quote: quoteMediaCost,
    ...(unavailable.length && {
      unavailable: `${unavailable.join(" ")} If asked for one of these, say so in a sentence.`,
    }),
  };
}
