const alphabet = "abcdefghijklmnopqrstuvwxyz234567";

/** A random ID of six characters that is easy to type in Slack. */
export function shortId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
    alphabet.charAt(byte & 31),
  ).join("");
}
