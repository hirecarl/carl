import { asSchema, jsonSchema } from "ai";
import type { FlexibleSchema } from "ai";
import { z } from "zod";

const none = z.object({});

/** Tool definitions as the provider receives them, for reservation estimates and size checks. */
export function toolsEstimate(
  descriptions: Readonly<Record<string, string>>,
  inputs: Readonly<Record<string, z.ZodType>>,
) {
  return JSON.stringify(
    Object.entries(descriptions).map(([name, description]) => {
      const input = Object.entries(inputs).find(([key]) => key === name)?.[1] ?? none;
      // The options the AI SDK uses when it converts a zod schema for a provider.
      const inputSchema = z.toJSONSchema(input, { target: "draft-7", io: "input" });
      delete inputSchema.$schema;
      return { name, description, inputSchema };
    }),
  );
}

/**
 * A tool's input schema without the `$schema` line the AI SDK adds. No provider needs it, and it
 * would cost about 57 bytes in every definition on every step.
 */
export function providerSchema(input: FlexibleSchema): FlexibleSchema {
  const schema = asSchema(input);
  return jsonSchema(
    async () => {
      const sent = { ...(await schema.jsonSchema) };
      delete sent.$schema;
      return sent;
    },
    schema.validate ? { validate: schema.validate } : {},
  );
}
