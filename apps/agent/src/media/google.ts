import type {
  ImageModel,
  ImageRequest,
  MediaResult,
  MediaUsage,
  ModelSpec,
  SpeechModel,
} from "@carl/core";
import { APICallError } from "ai";
import { z } from "zod";
import { fromBase64, toBase64 } from "./base64.js";

// Direct calls to generateContent: the AI SDK can't ask for MP3 and drops the finish reason and
// per-modality usage that the charge depends on (ADR 0053).
// source: https://ai.google.dev/api/generate-content
const baseURL = "https://generativelanguage.googleapis.com/v1beta";

const images: ModelSpec = { provider: "google", id: "gemini-nano-banana-2.1" };
const speeches: ModelSpec = { provider: "google", id: "gemini-3.8-flash-lite-tts" };
/** Some of Gemini TTS's prebuilt voices. Voice design and cloning are never used. */
const voices = ["Kore", "Puck", "Charon", "Aoede"] as const;

const imageOutputCap = 4_096;
/** Output tokens of one 1K image. */
const imageTokens = 1_120;
/** Audio is 25 tokens a second, so this is a little over five minutes. */
const speechOutputCap = 8_000;
/** Speech runs at about 15 characters a second; a slow reading takes under twice that. */
const speechTokens = (text: string) => Math.ceil(text.length / 15) * 25;
const speechCap = (text: string) => Math.min(speechOutputCap, 2 * speechTokens(text) + 250);
const aspectRatios = {
  square: "ASPECT_RATIO_ONE_BY_ONE",
  landscape: "ASPECT_RATIO_THREE_BY_TWO",
  portrait: "ASPECT_RATIO_TWO_BY_THREE",
} as const;

const tokenCount = z.int().nonnegative().default(0);
const byModality = z.array(z.object({ modality: z.string(), tokenCount })).default([]);
const response = z.object({
  candidates: z
    .array(
      z.object({
        finishReason: z.string().optional(),
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  thought: z.boolean().optional(),
                  inlineData: z.object({ mimeType: z.string(), data: z.base64() }).optional(),
                }),
              )
              .default([]),
          })
          .optional(),
      }),
    )
    .default([]),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  usageMetadata: z
    .object({
      promptTokenCount: tokenCount,
      candidatesTokenCount: tokenCount,
      thoughtsTokenCount: tokenCount,
      promptTokensDetails: byModality,
      candidatesTokensDetails: byModality,
    })
    .optional(),
});

function usageOf(usage: z.output<typeof response>["usageMetadata"]): MediaUsage | undefined {
  if (!usage) return;
  const text = (details: z.output<typeof byModality>) =>
    details.reduce((sum, item) => sum + (item.modality === "TEXT" ? item.tokenCount : 0), 0);
  const textInput = Math.min(text(usage.promptTokensDetails), usage.promptTokenCount);
  // Without details, output counts as media, which is the dearer rate.
  const textOutput = Math.min(text(usage.candidatesTokensDetails), usage.candidatesTokenCount);
  return {
    textInput,
    mediaInput: usage.promptTokenCount - textInput,
    textOutput: textOutput + usage.thoughtsTokenCount,
    mediaOutput: usage.candidatesTokenCount - textOutput,
  };
}

/** Finish reasons of a refusal on content grounds. */
const refusalReasons = new Set([
  "SAFETY",
  "IMAGE_SAFETY",
  "PROHIBITED_CONTENT",
  "IMAGE_PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "RECITATION",
  "IMAGE_RECITATION",
]);

/**
 * What an answer without a file means, and what Google charges for it.
 * source: https://ai.google.dev/gemini-api/docs/billing ("Am I charged for failed, blocked, or
 * canceled requests?"): a blocked prompt is free, SAFETY bills the input, other unusual finish
 * reasons are free.
 */
function withoutFile(body: z.output<typeof response>, usage: MediaUsage | undefined): MediaResult {
  const reason = body.candidates[0]?.finishReason;
  if (body.promptFeedback?.blockReason !== undefined) return { kind: "refused" };
  if (reason === "SAFETY")
    return { kind: "refused", usage: usage && { ...usage, textOutput: 0, mediaOutput: 0 } };
  if (reason !== undefined && refusalReasons.has(reason)) return { kind: "refused" };
  // A normal stop with words instead of a file is billed in full.
  if (reason === "STOP" || reason === "MAX_TOKENS") return { kind: "empty", usage };
  return { kind: "empty" };
}

async function generateContent(
  apiKey: string,
  spec: ModelSpec,
  parts: readonly object[],
  generationConfig: object,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<MediaResult> {
  const url = `${baseURL}/models/${spec.id}:generateContent`;
  const answer = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
    signal,
  });
  if (!answer.ok) {
    await answer.body?.cancel();
    // No request or response body: either can hold the member's text.
    throw new APICallError({
      message: "Google refused the request",
      url,
      requestBodyValues: {},
      statusCode: answer.status,
    });
  }
  const body = response.parse(await answer.json());
  const usage = usageOf(body.usageMetadata);
  const file = body.candidates[0]?.content?.parts.find(
    (part) => !part.thought && part.inlineData,
  )?.inlineData;
  if (!file) return withoutFile(body, usage);
  return {
    kind: "done",
    file: { bytes: fromBase64(file.data), mimeType: file.mimeType.split(";")[0] ?? "" },
    usage,
  };
}

const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

export function googleImages(apiKey: string, fetcher: typeof fetch = fetch): ImageModel {
  const usage = (request: ImageRequest, textInput: number, textOutput: number) => ({
    textInput,
    // An input image is about 1,120 tokens; large ones are read in up to about twice that.
    mediaInput: request.source ? 2 * imageTokens : 0,
    textOutput,
    mediaOutput: imageTokens,
  });
  return {
    spec: images,
    // One image, and the rest of the output cap as thinking.
    maxUsage: (request) => usage(request, bytesOf(request.prompt), imageOutputCap - imageTokens),
    estimateUsage: (request) => usage(request, Math.ceil(bytesOf(request.prompt) / 4), 0),
    generate: ({ prompt, shape, source }, signal) =>
      generateContent(
        apiKey,
        images,
        [
          { text: prompt },
          ...(source
            ? [
                {
                  inlineData: {
                    mimeType: source.mimeType,
                    data: toBase64(source.bytes),
                  },
                },
              ]
            : []),
        ],
        {
          responseModalities: ["IMAGE"],
          maxOutputTokens: imageOutputCap,
          // JPEG keeps a 1K image well inside the reply's 4 MiB of files.
          responseFormat: {
            image: {
              mimeType: "IMAGE_JPEG",
              aspectRatio: aspectRatios[shape],
              imageSize: "IMAGE_SIZE_ONE_K",
            },
          },
        },
        signal,
        fetcher,
      ),
  };
}

export function googleSpeech(apiKey: string, fetcher: typeof fetch = fetch): SpeechModel {
  const usage = (textInput: number, mediaOutput: number) => ({
    textInput,
    mediaInput: 0,
    textOutput: 0,
    mediaOutput,
  });
  return {
    spec: speeches,
    voices,
    maxUsage: ({ text }) => usage(bytesOf(text) + 16, speechCap(text)),
    estimateUsage: ({ text }) => usage(Math.ceil(bytesOf(text) / 4), speechTokens(text)),
    generate: ({ text, voice }, signal) =>
      generateContent(
        apiKey,
        speeches,
        [{ text }],
        {
          responseModalities: ["AUDIO"],
          maxOutputTokens: speechCap(text),
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          responseFormat: { audio: { mimeType: "AUDIO_MP3", bitRate: 64_000 } },
        },
        signal,
        fetcher,
      ),
  };
}
