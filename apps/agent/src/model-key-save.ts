import type { Logger, WorkspaceId } from "@carl/core";
import type { KeyProvider } from "@carl/slack";
import type { z } from "zod";
import { checkModelKey } from "./model-key-check.js";
import { modelKeyInput } from "./workspace-settings.js";

const keySite: Record<KeyProvider, string> = {
  anthropic: "Anthropic console",
  openai: "OpenAI platform",
  google: "Google AI Studio",
  openrouter: "OpenRouter",
};

/** Validate and check a key before handing it to the WorkspaceAgent for sealing. */
export async function saveCheckedModelKey(
  raw: { readonly provider: string | undefined; readonly key: string },
  workspaceId: WorkspaceId,
  logger: Logger,
  save: (input: z.output<typeof modelKeyInput>) => Promise<boolean>,
  storageUnavailable: string,
) {
  const input = modelKeyInput.safeParse(raw);
  if (!input.success) return input.error.issues[0]?.message ?? "Enter a valid key.";
  const { provider, key } = input.data;
  const check = await checkModelKey(provider, key);
  if (check === "rejected") {
    return `That key didn't work. Check it in the ${keySite[provider]} and paste it again.`;
  }
  if (check === "unchecked") logger.warn("model_key.check_skipped", { workspaceId, provider });
  try {
    if (!(await save(input.data))) return storageUnavailable;
  } catch {
    // An upstream exception can contain RPC input. Keep it out of responses and logs.
    return "Carl couldn't save the key. Try again.";
  }
}
