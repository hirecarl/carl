import type { MediaUsage } from "@carl/core";
import { APICallError } from "ai";
import { expect, it, vi } from "vitest";
import { toBase64 } from "../src/media/base64.js";
import { googleImages, googleSpeech } from "../src/media/google.js";
import { openaiImages } from "../src/media/openai.js";
import { mediaServices } from "../src/media/services.js";

const signal = new AbortController().signal;
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 7]);
const image = { prompt: "a red bike", shape: "square" } as const;

function answering(body: object, status = 200) {
  return vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body, { status })));
}

function sent(fetcher: ReturnType<typeof answering>) {
  const [url, init] = fetcher.mock.calls[0] ?? [];
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request");
  return { url, headers: new Headers(init.headers), body: JSON.parse(init.body) as unknown };
}

const usageMetadata = {
  promptTokenCount: 1_130,
  candidatesTokenCount: 1_120,
  thoughtsTokenCount: 40,
  promptTokensDetails: [
    { modality: "TEXT", tokenCount: 10 },
    { modality: "IMAGE", tokenCount: 1_120 },
  ],
  candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1_120 }],
};

it("asks Gemini for a JPEG edit of the source and reads usage by modality", async () => {
  const fetcher = answering({
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [
            { thought: true, inlineData: { mimeType: "image/png", data: toBase64(jpeg) } },
            { inlineData: { mimeType: "image/jpeg", data: toBase64(jpeg) } },
          ],
        },
      },
    ],
    usageMetadata,
  });
  const result = await googleImages("key", fetcher).generate(
    { ...image, shape: "portrait", source: { bytes: jpeg, mimeType: "image/jpeg" } },
    signal,
  );
  expect(result).toEqual({
    kind: "done",
    file: { bytes: jpeg, mimeType: "image/jpeg" },
    usage: { textInput: 10, mediaInput: 1_120, textOutput: 40, mediaOutput: 1_120 },
  });
  const request = sent(fetcher);
  expect(request.url).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-2.1:generateContent",
  );
  expect(request.headers.get("x-goog-api-key")).toBe("key");
  expect(request.body).toMatchObject({
    contents: [
      {
        parts: [
          { text: "a red bike" },
          { inlineData: { mimeType: "image/jpeg", data: toBase64(jpeg) } },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ["IMAGE"],
      maxOutputTokens: 4_096,
      responseFormat: {
        image: { mimeType: "IMAGE_JPEG", aspectRatio: "ASPECT_RATIO_TWO_BY_THREE" },
      },
    },
  });
});

it("asks Gemini for MP3 in a prebuilt voice", async () => {
  const mp3 = new Uint8Array([0xff, 0xf3, 1]);
  const fetcher = answering({
    candidates: [
      {
        finishReason: "STOP",
        content: { parts: [{ inlineData: { mimeType: "audio/mpeg", data: toBase64(mp3) } }] },
      },
    ],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 50 },
  });
  const speech = googleSpeech("key", fetcher);
  const result = await speech.generate({ text: "Hello", voice: speech.voices[1] ?? "" }, signal);
  // Without per-modality details, everything counts at the dearer media rate.
  expect(result).toMatchObject({
    kind: "done",
    usage: { textInput: 0, mediaInput: 4, textOutput: 0, mediaOutput: 50 },
  });
  expect(sent(fetcher).body).toMatchObject({
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
      responseFormat: { audio: { mimeType: "AUDIO_MP3" } },
    },
  });
});

const spent = { textInput: 10, mediaInput: 1_120, textOutput: 40, mediaOutput: 1_120 };

it.each([
  ["a blocked prompt", { promptFeedback: { blockReason: "SAFETY" } }, { kind: "refused" }],
  [
    "SAFETY, which bills the input",
    { candidates: [{ finishReason: "SAFETY" }] },
    { kind: "refused", usage: { ...spent, textOutput: 0, mediaOutput: 0 } },
  ],
  ["IMAGE_SAFETY", { candidates: [{ finishReason: "IMAGE_SAFETY" }] }, { kind: "refused" }],
  [
    "words instead of a file",
    { candidates: [{ finishReason: "STOP", content: { parts: [{}] } }] },
    { kind: "empty", usage: spent },
  ],
  ["another reason", { candidates: [{ finishReason: "OTHER" }] }, { kind: "empty" }],
])("charges for %s as Google does", async (_name, body, expected) => {
  const fetcher = answering({ ...body, usageMetadata });
  await expect(googleImages("key", fetcher).generate(image, signal)).resolves.toEqual(expected);
});

it("throws a status error that carries no request or response text", async () => {
  const fetcher = answering({ error: { message: "a red bike" } }, 429);
  const failed = googleImages("key", fetcher).generate(image, signal);
  await expect(failed).rejects.toBeInstanceOf(APICallError);
  await expect(failed).rejects.toMatchObject({ statusCode: 429, requestBodyValues: {} });
});

it("reserves more than the estimate, and more for an edit", () => {
  for (const model of [googleImages("key"), openaiImages("key")]) {
    const edit = { ...image, source: { bytes: jpeg, mimeType: "image/jpeg" } };
    const output = (use: MediaUsage) => use.textOutput + use.mediaOutput;
    expect(output(model.maxUsage(image))).toBeGreaterThan(output(model.estimateUsage(image)));
    expect(model.maxUsage(edit).mediaInput).toBeGreaterThan(model.maxUsage(image).mediaInput);
  }
  const speech = googleSpeech("key");
  const request = { text: "x".repeat(4_000), voice: "Kore" };
  expect(speech.maxUsage(request).mediaOutput).toBeGreaterThanOrEqual(
    speech.estimateUsage(request).mediaOutput,
  );
});

it("generates and edits with OpenAI and splits the input tokens", async () => {
  const fetcher = answering({
    created: 1,
    data: [{ b64_json: toBase64(jpeg) }],
    output_format: "jpeg",
    usage: {
      input_tokens: 110,
      output_tokens: 1_449,
      total_tokens: 1_559,
      input_tokens_details: { text_tokens: 10, image_tokens: 100 },
    },
  });
  const model = openaiImages("key", fetcher);
  await expect(model.generate(image, signal)).resolves.toMatchObject({
    kind: "done",
    file: { mimeType: "image/jpeg" },
    usage: { textInput: 10, mediaInput: 100, textOutput: 0, mediaOutput: 1_449 },
  });
  expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/images/generations");
  expect(sent(fetcher).body).toMatchObject({
    model: "gpt-image-2.6-flare",
    size: "1024x1024",
    quality: "medium",
    output_format: "jpeg",
  });
  expect(sent(fetcher).body).not.toHaveProperty("response_format");
  await model.generate({ ...image, source: { bytes: jpeg, mimeType: "image/jpeg" } }, signal);
  expect(fetcher.mock.calls[1]?.[0]).toBe("https://api.openai.com/v1/images/edits");
});

it("turns an OpenAI content refusal into a free refusal, and lets other errors through", async () => {
  const refused = answering({ error: { code: "moderation_blocked", message: "no" } }, 400);
  await expect(openaiImages("key", refused).generate(image, signal)).resolves.toEqual({
    kind: "refused",
  });
  const failed = answering({ error: { code: "invalid_value", message: "bad" } }, 400);
  await expect(openaiImages("key", failed).generate(image, signal)).rejects.toBeInstanceOf(
    APICallError,
  );
  expect(failed).toHaveBeenCalledOnce();
});

it.each([
  [{ google: "g", openai: "o" }, "anthropic", "google", true],
  [{ google: "g", openai: "o" }, "openai", "openai", true],
  [{ openai: "o" }, "bedrock", "openai", false],
  [{}, "anthropic", undefined, false],
] as const)("picks providers from %o for a %s chat model", (keys, chat, provider, speaks) => {
  const services = mediaServices(keys, chat, "selfhost");
  expect(services.image?.spec.provider).toBe(provider);
  expect(services.speech !== undefined).toBe(speaks);
  expect(services.unavailable === undefined).toBe(speaks);
});

it.each([
  ["selfhost", "an admin can add a Google key"],
  ["own-key", "runs on its own AI key"],
  ["hosted", "isn't set up on this Carl"],
] as const)("tells a %s workspace why spoken audio is off", (setup, text) => {
  expect(mediaServices({ openai: "o" }, "openai", setup).unavailable).toContain(text);
});
