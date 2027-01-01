import { inboundFileLimits } from "../chat.js";

/** Slack makes thumbnails of other image types, such as HEIC. SVG is text. */
export function isImage(mime: string | undefined): mime is string {
  return mime !== undefined && mime.startsWith("image/") && mime !== "image/svg+xml";
}

const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const ascii = new TextDecoder();

function gifDimensions(view: DataView): [number, number] | undefined {
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  const tableBytes = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  let offset = 13 + tableBytes(view.getUint8(10));
  let frame = false;
  while (offset < view.byteLength) {
    const kind = view.getUint8(offset++);
    if (kind === 0x3b) return frame ? [width, height] : undefined;
    if (kind === 0x2c && !frame && offset + 9 <= view.byteLength) {
      const right = view.getUint16(offset, true) + view.getUint16(offset + 4, true);
      const bottom = view.getUint16(offset + 2, true) + view.getUint16(offset + 6, true);
      if (right > width || bottom > height) return;
      offset += 10 + tableBytes(view.getUint8(offset + 8));
      frame = true;
    } else if (kind === 0x21) {
      offset += 1;
    } else {
      return;
    }
    while (offset < view.byteLength) {
      const count = view.getUint8(offset++);
      if (!count) break;
      offset += count;
    }
  }
}

function dimensions(bytes: Uint8Array, mime: string): [number, number] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (start: number, end: number) => ascii.decode(bytes.subarray(start, end));
  if (
    mime === "image/png" &&
    bytes.length >= 24 &&
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    tag(12, 16) === "IHDR"
  )
    return [view.getUint32(16), view.getUint32(20)];
  if (mime === "image/gif" && bytes.length >= 13 && ["GIF87a", "GIF89a"].includes(tag(0, 6)))
    return gifDimensions(view);
  if (
    mime === "image/webp" &&
    bytes.length >= 30 &&
    tag(0, 4) === "RIFF" &&
    tag(8, 12) === "WEBP"
  ) {
    const kind = tag(12, 16);
    if (kind === "VP8X" && !(view.getUint8(20) & 2))
      return [1 + (view.getUint32(23, true) & 0xffffff), 1 + (view.getUint32(26, true) & 0xffffff)];
    if (kind === "VP8L" && bytes[20] === 0x2f) {
      const size = view.getUint32(21, true);
      return [1 + (size & 0x3fff), 1 + ((size >> 14) & 0x3fff)];
    }
    if (kind === "VP8 " && view.getUint16(23) === 0x9d01 && bytes[25] === 0x2a)
      return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
  }
  if (mime === "image/jpeg" && bytes.length >= 4 && view.getUint16(0) === 0xffd8) {
    let marker = 2;
    while (marker + 4 <= bytes.length && bytes[marker] === 0xff) {
      const kind = view.getUint8(marker + 1);
      if ([0xc0, 0xc1, 0xc2].includes(kind) && marker + 9 <= bytes.length)
        return [view.getUint16(marker + 7), view.getUint16(marker + 5)];
      if (kind === 0xda || kind === 0xd9) break;
      const size = view.getUint16(marker + 2);
      if (size < 2) break;
      marker += 2 + size;
    }
  }
}

/** The image's type from its own bytes, or undefined when Carl can't send it to a model. */
export function threadImageType(bytes: Uint8Array) {
  if (bytes.byteLength > inboundFileLimits.imageBytes) return;
  for (const mime of imageTypes) {
    const size = dimensions(bytes, mime);
    if (size?.every((side) => side > 0 && side <= inboundFileLimits.imageSide)) return mime;
  }
}
