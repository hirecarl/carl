import { createOpenAI } from "@ai-sdk/openai";
import type { ImageModel, ImageRequest, MediaUsage, ModelSpec } from "@carl/core";
import { APICallError, NoImageGeneratedError, generateImage } from "ai";
import { z } from "zod";

const images: ModelSpec = { provider: "openai", id: "gpt-image-2.6-flare" };
/** Output tokens of one medium-quality square image. */
// source: https://developers.openai.com/api/docs/guides/image-generation#calculating-costs
const imageTokens = 1_449;
/** Above high quality, so a hold covers the medium-quality request. */
const imageOutputCap = 2_000;
/** The most an input image is read as. */
const imageInputCap = 8_000;
const sizes = {
  square: "1024x1024",
  landscape: "1536x1024",
  portrait: "1024x1536",
} as const;

const inputDetails = z.object({ imageTokens: z.int().default(0), textTokens: z.int().default(0) });
const refusal = z.object({
  error: z.object({ code: z.enum(["moderation_blocked", "content_policy_violation"]) }),
});

/** A content refusal comes back as an error, which OpenAI doesn't bill. */
function refused(error: unknown) {
  return APICallError.isInstance(error) && refusal.safeParse(error.data).success;
}

export function openaiImages(apiKey: string, fetcher: typeof fetch = fetch): ImageModel {
  const model = createOpenAI({ apiKey, fetch: fetcher }).image(images.id);
  const usage = ({ prompt, source }: ImageRequest, mediaOutput: number): MediaUsage => ({
    textInput: new TextEncoder().encode(prompt).byteLength,
    mediaInput: source ? imageInputCap : 0,
    textOutput: 0,
    mediaOutput,
  });
  return {
    spec: images,
    maxUsage: (request) => usage(request, imageOutputCap),
    estimateUsage: (request) => usage(request, imageTokens),
    async generate({ prompt, shape, source }, signal) {
      try {
        const result = await generateImage({
          model,
          prompt: source ? { text: prompt, images: [source.bytes] } : prompt,
          size: sizes[shape],
          maxRetries: 0,
          abortSignal: signal,
          providerOptions: {
            openai: {
              quality: "medium",
              complexity: "medium",
              outputFormat: "jpeg",
              outputCompression: 90,
            },
          },
        });
        const { inputTokens, outputTokens } = result.usage;
        const split = inputDetails.safeParse(
          z
            .object({ images: z.array(z.unknown()) })
            .safeParse(result.calls[0]?.providerMetadata?.openai).data?.images[0],
        ).data;
        return {
          kind: "done",
          file: { bytes: result.image.uint8Array, mimeType: result.image.mediaType },
          usage:
            inputTokens === undefined || outputTokens === undefined
              ? undefined
              : {
                  textInput: split?.textTokens ?? 0,
                  // Unsplit input counts at the dearer image rate.
                  mediaInput: inputTokens - (split?.textTokens ?? 0),
                  textOutput: 0,
                  mediaOutput: outputTokens,
                },
        };
      } catch (error) {
        if (refused(error)) return { kind: "refused" };
        if (NoImageGeneratedError.isInstance(error)) return { kind: "empty" };
        throw error;
      }
    },
  };
}
