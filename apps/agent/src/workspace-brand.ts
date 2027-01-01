import { brandText, memberId, readLogo, workspaceId } from "@carl/core";
import type { BrandKit } from "@carl/core";
import type { Agent } from "agents";
import { z } from "zod";

/** The fields as typed. `brandText` validates them, so every caller gets the same answer. */
export const brandFields = z.object({
  colors: z.string().max(100),
  font: z.string().max(200),
  tone: z.string().max(2_000),
});

/** A change from the dashboard or App Home. Empty text clears a field; no `logo` keeps it. */
export const brandChange = z.object({
  workspaceId,
  setBy: memberId,
  text: brandFields,
  logo: z.union([z.literal("remove"), z.instanceof(Uint8Array)]).optional(),
});

const row = z.object({
  colors: z.string().transform((text) => z.array(z.string()).parse(JSON.parse(text))),
  font: z.string(),
  tone: z.string(),
  logo_type: z.enum(["png", "jpeg"]).nullable(),
  /** Base64: the SQL helper binds text, not bytes. */
  logo: z.string().nullable(),
});

const toByte = (char: string) => char.charCodeAt(0);
export const base64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

/** The workspace's brand kit (ADR 0061), one row in the WorkspaceAgent's SQLite. */
export class WorkspaceBrand {
  constructor(private readonly sql: Agent<Env>["sql"]) {
    sql`CREATE TABLE IF NOT EXISTS brand_kit (
      id INTEGER PRIMARY KEY CHECK (id = 1), colors TEXT NOT NULL, font TEXT NOT NULL,
      tone TEXT NOT NULL, logo_type TEXT, logo TEXT, set_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`;
  }

  get(): BrandKit | undefined {
    const found = this.sql`SELECT * FROM brand_kit WHERE id = 1`[0];
    if (!found) return;
    const { colors, font, tone, logo, logo_type: type } = row.parse(found);
    return {
      colors,
      font,
      tone,
      ...(type && logo && { logo: { type, bytes: Uint8Array.from(atob(logo), toByte) } }),
    };
  }

  /** Saves the change, or says what is wrong with the logo. An empty kit is removed. */
  save({ text, logo, setBy }: z.output<typeof brandChange>, now: number) {
    const fields = brandText.safeParse(text);
    if (!fields.success)
      return {
        kind: "invalid",
        message: fields.error.issues[0]?.message ?? "Check the brand kit and try again.",
      } as const;
    const kept = logo === undefined ? this.get()?.logo : undefined;
    const next = logo instanceof Uint8Array ? readLogo(logo) : kept;
    if (typeof next === "string") return { kind: "invalid", message: next } as const;
    const { colors, font, tone } = fields.data;
    const cleared = !next && !colors.length && !font && !tone;
    if (cleared) this.sql`DELETE FROM brand_kit`;
    else
      this.sql`INSERT OR REPLACE INTO brand_kit VALUES (1, ${JSON.stringify(colors)}, ${font},
        ${tone}, ${next?.type ?? null}, ${next ? base64(next.bytes) : null}, ${setBy}, ${now})`;
    return { kind: "saved", cleared } as const;
  }
}

/** The kit for App Home: the text, and whether there is a logo. */
export function brandHome(kit: BrandKit | undefined) {
  const { colors = [], font = "", tone = "" } = kit ?? {};
  return { colors, font, tone, logo: kit?.logo !== undefined };
}

export type BrandSave = ReturnType<WorkspaceBrand["save"]> | { readonly kind: "forbidden" };

export const brandNotices = (result: BrandSave) => {
  if (result.kind === "forbidden")
    return "Only a Slack workspace admin or owner can change this setting.";
  if (result.kind === "invalid") return result.message;
  return result.cleared ? "Brand kit removed." : "Brand kit saved.";
};
