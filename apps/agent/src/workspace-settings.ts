import { WORKSPACE_INSTRUCTIONS_LIMIT, memberId, modelSpec } from "@carl/core";
import type { MemberId, ModelSpec } from "@carl/core";
import type { KeyProvider } from "@carl/slack";
import type { Agent } from "agents";
import { z } from "zod";

export const keyProvider = z.enum(["anthropic", "openai", "google", "openrouter"]);
const keyPrefix: Record<KeyProvider, string> = {
  anthropic: "sk-ant-",
  openai: "sk-",
  google: "AIza",
  openrouter: "sk-or-",
};

/** A key typed into App Home. App Home also checks it with the provider before saving it. */
export const modelKeyInput = z
  .object({
    provider: keyProvider,
    key: z.string().trim().min(20).max(512).regex(/^\S+$/, "Remove spaces from the key."),
  })
  .refine(({ provider, key }) => key.startsWith(keyPrefix[provider]), {
    path: ["key"],
    error: "That doesn't look like a key for this provider.",
  });

/** Saved trimmed; an empty value removes the instructions. */
export const workspaceInstructionsInput = z
  .string()
  .trim()
  .max(WORKSPACE_INSTRUCTIONS_LIMIT, {
    error: `Keep the instructions to ${String(WORKSPACE_INSTRUCTIONS_LIMIT)} characters or fewer.`,
  });

const valueRow = z.object({ value: z.string() });
const modelKey = "default_model";
const alwaysAllowKey = "always_allow_button";
const instructionsKey = "workspace_instructions";
const sealedKey = (provider: KeyProvider) => `model_key:${provider}`;
const chosenMembersKey = "chosen_members";

/** The members an admin limited Carl to (ADR 0058). */
export const chosenMembersInput = z.array(memberId).max(100);

/** Workspace settings chosen in App Home, kept in the WorkspaceAgent's SQLite. */
export class WorkspaceSettings {
  constructor(private readonly sql: Agent<Env>["sql"]) {
    sql`CREATE TABLE IF NOT EXISTS workspace_settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      set_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`;
  }

  model(): ModelSpec | undefined {
    const value = this.get(modelKey);
    if (value === undefined) return;
    const parsed = modelSpec.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  }

  setModel(spec: ModelSpec, setBy: MemberId, now: number) {
    this.set(modelKey, JSON.stringify(modelSpec.parse(spec)), setBy, now);
  }

  alwaysAllowShown() {
    return this.get(alwaysAllowKey) !== "hidden";
  }

  setAlwaysAllowShown(shown: boolean, setBy: MemberId, now: number) {
    this.set(alwaysAllowKey, shown ? "shown" : "hidden", setBy, now);
  }

  instructions(): string | undefined {
    return this.get(instructionsKey);
  }

  /** Saves the instructions, or removes them when `text` is empty. */
  setInstructions(text: string, setBy: MemberId, now: number) {
    const value = workspaceInstructionsInput.parse(text);
    if (value) this.set(instructionsKey, value, setBy, now);
    else this.sql`DELETE FROM workspace_settings WHERE key = ${instructionsKey}`;
  }

  /** Null means everyone in the workspace may use Carl. Admins always may. */
  chosenMembers(): MemberId[] | null {
    const value = this.get(chosenMembersKey);
    if (value === undefined) return null;
    const parsed = chosenMembersInput.safeParse(JSON.parse(value));
    // An unreadable list leaves only the admins in, never everyone.
    return parsed.success ? parsed.data : [];
  }

  setChosenMembers(members: MemberId[] | null, setBy: MemberId, now: number) {
    if (members === null) this.sql`DELETE FROM workspace_settings WHERE key = ${chosenMembersKey}`;
    else {
      const value = JSON.stringify(chosenMembersInput.parse(members));
      this.set(chosenMembersKey, value, setBy, now);
    }
  }

  /** The sealed envelope; only the WorkspaceAgent can open it. */
  sealedKey(provider: KeyProvider): string | undefined {
    return this.get(sealedKey(provider));
  }

  setSealedKey(provider: KeyProvider, sealed: string, setBy: MemberId, now: number) {
    this.set(sealedKey(provider), sealed, setBy, now);
  }

  removeSealedKey(provider: KeyProvider) {
    this.sql`DELETE FROM workspace_settings WHERE key = ${sealedKey(provider)}`;
  }

  private get(key: string) {
    const [row] = this.sql`SELECT value FROM workspace_settings WHERE key = ${key}`;
    return row === undefined ? undefined : valueRow.parse(row).value;
  }

  private set(key: string, value: string, setBy: MemberId, now: number) {
    const actor = memberId.parse(setBy);
    this.sql`INSERT INTO workspace_settings (key, value, set_by, updated_at)
      VALUES (${key}, ${value}, ${actor}, ${now})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value,
        set_by = excluded.set_by, updated_at = excluded.updated_at`;
  }
}
