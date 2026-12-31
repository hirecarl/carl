/** File types Carl accepts from a media provider, told apart by their first bytes, not their names. */
const signatures = [
  { mimeType: "image/png", extension: "png", parts: [[0, "\x89PNG\r\n\x1a\n"]] },
  { mimeType: "image/jpeg", extension: "jpg", parts: [[0, "\xff\xd8\xff"]] },
  {
    mimeType: "image/webp",
    extension: "webp",
    parts: [
      [0, "RIFF"],
      [8, "WEBP"],
    ],
  },
  { mimeType: "audio/mpeg", extension: "mp3", parts: [[0, "ID3"]] },
] as const;

function matches(bytes: Uint8Array, offset: number, text: string) {
  return text.split("").every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

export function sniffMediaType(bytes: Uint8Array) {
  const found = signatures.find(({ parts }) =>
    parts.every(([offset, text]) => matches(bytes, offset, text)),
  );
  if (found) return { mimeType: found.mimeType, extension: found.extension };
  // An MP3 without an ID3 tag starts at a frame header: eleven set bits, then layer III.
  const [first, second = 0] = bytes;
  if (first === 0xff && (second & 0xe6) === 0xe2)
    return { mimeType: "audio/mpeg" as const, extension: "mp3" as const };
}
