// The Workers types don't describe Node's Buffer, so base64 goes through atob and btoa.
export function fromBase64(data: string): Uint8Array {
  return Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
}

export function toBase64(bytes: Uint8Array): string {
  // Chunked: one call can't take millions of arguments.
  const size = 0x8000;
  let binary = "";
  for (let start = 0; start < bytes.byteLength; start += size)
    binary += String.fromCharCode(...bytes.subarray(start, start + size));
  return btoa(binary);
}
