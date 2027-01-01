import { expect, it } from "vitest";
import { brandImageNote, brandLimits, brandNote, brandText, readLogo } from "./brand.js";

/** The first bytes of a PNG of this size; Carl reads no further. */
function png(width: number, height: number, length = 32) {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

/** A JPEG with one application segment before its frame header. */
const jpeg = (width: number, height: number) =>
  new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0,
    4,
    0,
    0,
    0xff,
    0xc0,
    0,
    11,
    8,
    height >> 8,
    height & 255,
    width >> 8,
    width & 255,
    1,
    1,
    0,
    0,
  ]);

it("takes PNG and JPEG logos by their content", () => {
  expect(readLogo(png(200, 80))).toMatchObject({ type: "png" });
  expect(readLogo(jpeg(640, 480))).toMatchObject({ type: "jpeg" });
});

it.each([
  ["an SVG", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
  ["a GIF", "GIF89a\u0001\u0000\u0001\u0000"],
  ["an HTML page", "<!doctype html>"],
  ["nothing", ""],
])("refuses %s", (_name, text) => {
  expect(readLogo(new TextEncoder().encode(text))).toContain("PNG or JPEG");
});

it("refuses logos that are too heavy, too wide or have no size", () => {
  expect(readLogo(png(10, 10, brandLimits.logoBytes + 1))).toContain("256 KB");
  expect(readLogo(png(brandLimits.logoSide + 1, 10))).toContain("pixels");
  expect(readLogo(jpeg(10, brandLimits.logoSide + 1))).toContain("pixels");
  expect(readLogo(png(0, 10))).toContain("PNG or JPEG");
});

const text = { colors: "", font: "", tone: "" };

it("reads colours typed as one line and holds the limits", () => {
  expect(brandText.parse({ ...text, colors: "#0A2540, ff5500" }).colors).toEqual([
    "#0a2540",
    "#ff5500",
  ]);
  for (const bad of [
    { colors: "navy" },
    { colors: "#111111 #222222 #333333 #444444 #555555" },
    { font: 'Inter"/><x' },
    { font: "a".repeat(brandLimits.font + 1) },
    { tone: "a".repeat(brandLimits.tone + 1) },
  ])
    expect(brandText.safeParse({ ...text, ...bad }).success).toBe(false);
});

it("says how to leave the brand out, and adds nothing to images when there is nothing to add", () => {
  const kit = brandText.parse({ colors: "#112233", font: "Inter", tone: "Plain and warm." });
  expect(brandNote(kit)).toContain("#112233");
  expect(brandNote(kit)).toContain("Plain and warm.");
  expect(brandNote(kit)).toContain("carl_brand.off()");
  expect(brandImageNote(kit)).toContain("#112233");
  expect(brandImageNote(brandText.parse(text))).toBe("");
});
