import type { convertManifestCode } from "@carl/github";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";

type AppSecrets = Awaited<ReturnType<typeof convertManifestCode>>["secrets"];
const stateCookie = "carl-github-state";
const secretsCookie = "carl-github-secrets";
const secretsTail = "carl-github-secrets-tail";
const stateTtl = 3_600;
const secretsTtl = 600;
const maxCookieValue = 3_800;
const ivLength = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cookie = { path: "/github", httpOnly: true, secure: true, prefix: "secure" } as const;
const lax = { ...cookie, sameSite: "Lax" } as const;
const strict = { ...cookie, sameSite: "Strict" } as const;
const sealedSecrets = z.object({
  expires: z.int(),
  secrets: z.object({
    GITHUB_APP_ID: z.string(),
    GITHUB_APP_SLUG: z.string(),
    GITHUB_APP_PRIVATE_KEY: z.string(),
    GITHUB_WEBHOOK_SECRET: z.string().min(1),
  }),
});

function encodeCookieBytes(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeCookieBytes(value: string) {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function setupCookies(context: Context, secret: string, origin: string) {
  async function deriveKey(
    info: string,
    algorithm: SubtleCryptoImportKeyAlgorithm,
    usage: string[],
  ) {
    const root = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
      "deriveKey",
    ]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: encoder.encode(origin), info: encoder.encode(info) },
      root,
      algorithm,
      false,
      usage,
    );
  }

  const stateKey = () =>
    deriveKey("carl/github-manifest/state/v1", { name: "HMAC", hash: "SHA-256" }, [
      "sign",
      "verify",
    ]);
  const secretsKey = () =>
    deriveKey("carl/github-manifest/secrets/v1", { name: "AES-GCM", length: 256 }, [
      "encrypt",
      "decrypt",
    ]);

  return {
    async createState() {
      const payload = `${String(Date.now() + stateTtl * 1_000)}.${crypto.randomUUID()}`;
      const signature = await crypto.subtle.sign("HMAC", await stateKey(), encoder.encode(payload));
      const state = `${payload}.${encodeCookieBytes(new Uint8Array(signature))}`;
      setCookie(context, stateCookie, state, { ...lax, maxAge: stateTtl });
      return state;
    },
    async verifyState(state: string) {
      if (state !== getCookie(context, stateCookie, "secure")) return false;
      const [expires, nonce, signature, extra] = state.split(".");
      if (
        !expires ||
        !nonce ||
        !signature ||
        extra !== undefined ||
        !/^\d{13}$/.test(expires) ||
        Number(expires) <= Date.now() ||
        !/^[\da-f-]{36}$/.test(nonce) ||
        !/^[\w-]{43}$/.test(signature)
      )
        return false;
      const valid = await crypto.subtle.verify(
        "HMAC",
        await stateKey(),
        decodeCookieBytes(signature),
        encoder.encode(`${expires}.${nonce}`),
      );
      if (valid) deleteCookie(context, stateCookie, lax);
      return valid;
    },
    async sealSecrets(secrets: AppSecrets) {
      const iv = crypto.getRandomValues(new Uint8Array(ivLength));
      const payload = encoder.encode(
        JSON.stringify({ expires: Date.now() + secretsTtl * 1_000, secrets }),
      );
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        await secretsKey(),
        payload,
      );
      const bytes = new Uint8Array([...iv, ...new Uint8Array(ciphertext)]);
      if (Math.ceil((bytes.length * 4) / 3) > maxCookieValue * 2) return false;
      const value = encodeCookieBytes(bytes);
      const options = { ...strict, maxAge: secretsTtl };
      setCookie(context, secretsCookie, value.slice(0, maxCookieValue), options);
      const tail = value.slice(maxCookieValue);
      if (tail) setCookie(context, secretsTail, tail, options);
      else if (getCookie(context, secretsTail, "secure"))
        deleteCookie(context, secretsTail, strict);
      return true;
    },
    async takeSecrets() {
      const first = getCookie(context, secretsCookie, "secure");
      const tail = getCookie(context, secretsTail, "secure");
      if (first !== undefined) deleteCookie(context, secretsCookie, strict);
      if (tail !== undefined) deleteCookie(context, secretsTail, strict);
      if (!first || first.length > maxCookieValue || (tail?.length ?? 0) > maxCookieValue) return;
      const value = first + (tail ?? "");
      if (!z.base64url().safeParse(value).success) return;
      const bytes = decodeCookieBytes(value);
      const iv = bytes.subarray(0, ivLength);
      const key = await secretsKey();
      try {
        const payload = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv },
          key,
          bytes.subarray(ivLength),
        );
        const result = sealedSecrets.safeParse(JSON.parse(decoder.decode(payload)));
        if (result.success && result.data.expires > Date.now()) return result.data.secrets;
      } catch {
        // Invalid ciphertext is treated as an expired download.
        return;
      }
    },
  };
}
