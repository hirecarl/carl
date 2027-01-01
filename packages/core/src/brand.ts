import { z } from "zod";

/** What one workspace's brand kit may hold (ADR 0061). */
export const brandLimits = {
  logoBytes: 256 * 1024,
  /** Pixels on either side, so a small file can't unpack into a huge picture. */
  logoSide: 4_000,
  colors: 4,
  font: 60,
  tone: 300,
};

const colorHelp = `Give up to ${String(brandLimits.colors)} colours as hex codes, like #0a2540.`;
const color = z.string().regex(/^#[0-9a-f]{6}$/, { error: colorHelp });

/** Colours typed as one line, such as "#0A2540, ff5500". */
const colors = z
  .string()
  .max(100)
  .transform((text) =>
    text
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((part) => `#${part.replace(/^#/, "").toLowerCase()}`),
  )
  .pipe(z.array(color, { error: colorHelp }).max(brandLimits.colors, { error: colorHelp }));

/** The text an admin types. An empty field clears that part. */
export const brandText = z.object({
  colors,
  // Written into document themes, so only characters a font name needs.
  font: z
    .string()
    .trim()
    .max(brandLimits.font, { error: "The font name is too long." })
    .regex(/^[\p{L}\p{N} _-]*$/u, "Use letters, numbers, spaces and hyphens in the font name."),
  tone: z
    .string()
    .trim()
    .max(brandLimits.tone, {
      error: `Keep the tone note to ${String(brandLimits.tone)} characters or fewer.`,
    }),
});
export type BrandText = z.output<typeof brandText>;

export interface BrandLogo {
  readonly type: "png" | "jpeg";
  readonly bytes: Uint8Array;
}

export interface BrandKit extends BrandText {
  readonly logo?: BrandLogo | undefined;
}

const startsWith = (bytes: Uint8Array, offset: number, values: readonly number[]) =>
  values.every((value, index) => bytes[offset + index] === value);

const uint16 = (bytes: Uint8Array, at: number) => (bytes[at] ?? 0) * 256 + (bytes[at + 1] ?? 0);
const uint32 = (bytes: Uint8Array, at: number) =>
  uint16(bytes, at) * 65_536 + uint16(bytes, at + 2);

function pngSize(bytes: Uint8Array) {
  // The first chunk is always IHDR, which starts with the width and height.
  if (!startsWith(bytes, 12, [0x49, 0x48, 0x44, 0x52])) return;
  return [uint32(bytes, 16), uint32(bytes, 20)] as const;
}

function jpegSize(bytes: Uint8Array) {
  let at = 2;
  while (at + 9 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1] ?? 0;
    // A start-of-frame segment holds the height and width.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return [uint16(bytes, at + 7), uint16(bytes, at + 5)] as const;
    at += 2 + uint16(bytes, at + 2);
  }
}

/**
 * A logo by its first bytes, never its name. Only PNG and JPEG: an SVG can carry scripts and links.
 * Returns what is wrong with the file, in words for the admin.
 */
export function readLogo(bytes: Uint8Array): BrandLogo | string {
  if (bytes.length > brandLimits.logoBytes) return "The logo can be up to 256 KB.";
  const png = startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpeg = startsWith(bytes, 0, [0xff, 0xd8, 0xff]);
  const size = png ? pngSize(bytes) : jpeg ? jpegSize(bytes) : undefined;
  if (!size || size.includes(0)) return "Upload the logo as a PNG or JPEG file.";
  if (size.some((side) => side > brandLimits.logoSide))
    return `The logo can be up to ${String(brandLimits.logoSide)} pixels on each side.`;
  return { type: png ? "png" : "jpeg", bytes };
}

/** Told to the model the first time a task is about to make a file, so other tasks never pay. */
export function brandNote({ colors: palette, tone }: BrandKit) {
  return [
    "This workspace has a brand kit set by an admin, so the code did not run yet.",
    "Carl applies its colours, font and logo to charts and to carl_report, carl_docx and carl_deck files on its own.",
    ...(palette.length ? [`Brand colours: ${palette.join(", ")}.`] : []),
    ...(tone ? [`Write the text in this tone: ${tone}`] : []),
    "If the member asked for a file without branding, start the code with: import carl_brand; carl_brand.off()",
    "Now call run_python again.",
  ].join("\n");
}

/** Added to an image request on its way to the provider, not to the model's prompt. */
export function brandImageNote({ colors: palette, tone }: BrandKit) {
  const parts = [
    ...(palette.length ? [`colours ${palette.join(", ")}`] : []),
    ...(tone ? [`tone: ${tone}`] : []),
  ];
  return parts.length
    ? `\n\nBrand ${parts.join("; ")}. Follow this unless the description above says otherwise.`
    : "";
}
