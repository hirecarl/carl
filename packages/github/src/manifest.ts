import { UpstreamError, ValidationError } from "@carl/core";
import { z } from "zod";
import { tokenPermissions } from "./app.js";
import { githubCall, githubFetch } from "./client.js";

const login = z
  .string()
  .max(39)
  .regex(/^[a-z\d]+(?:-[a-z\d]+)*$/i);
const appSlug = z.string().regex(/^[a-z\d]+(?:-[a-z\d]+)*$/);
const conversion = z.object({
  id: z.int().positive(),
  slug: appSlug,
  html_url: z.url().refine((value) => new URL(value).origin === "https://github.com"),
  owner: z.object({ login, type: z.enum(["User", "Organization"]) }),
  pem: z.string(),
  webhook_secret: z.string().min(1),
});
const registration = z.object({ name: z.string().trim().min(1).max(34), org: login.optional() });

function appSettings(slug: string, owner?: string) {
  return owner
    ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/${slug}`
    : `https://github.com/settings/apps/${slug}`;
}

export function githubAppRegistration(origin: string, input: { name: string; org?: string }) {
  const fields = registration.safeParse(input);
  if (!fields.success) return;
  return {
    action: appSettings("new", fields.data.org),
    manifest: {
      name: fields.data.name,
      url: origin,
      hook_attributes: { url: `${origin}/github/webhook`, active: true },
      redirect_url: `${origin}/github/created`,
      public: false,
      default_permissions: { ...tokenPermissions.read, ...tokenPermissions.write },
      default_events: ["issues", "pull_request"],
      description: "Carl prepares pull requests from Slack.",
    },
  };
}

function der(tag: number, content: Uint8Array) {
  const length = content.length;
  if (length < 128) return new Uint8Array([tag, length, ...content]);
  const octets: number[] = [];
  for (let remaining = length; remaining > 0; remaining = Math.floor(remaining / 256)) {
    octets.unshift(remaining % 256);
  }
  return new Uint8Array([tag, 0x80 | octets.length, ...octets, ...content]);
}

function toPkcs8(pem: string) {
  const match =
    /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\r?\n([A-Za-z\d+/=\r\n]+)\r?\n-----END \1-----$/.exec(
      pem.trim(),
    );
  const body = match?.[2]?.replace(/[\r\n]/g, "");
  if (!body || !z.base64().safeParse(body).success) {
    throw new ValidationError("GitHub returned an unsupported private key.");
  }
  if (match?.[1] === "PRIVATE KEY") return pem;

  // PrivateKeyInfo version 0 and rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters.
  const prefix = [
    0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  ];
  const pkcs1 = Uint8Array.from(atob(body), (character) => character.charCodeAt(0));
  const key = der(0x30, new Uint8Array([...prefix, ...der(0x04, pkcs1)]));
  const base64 = btoa(Array.from(key, (byte) => String.fromCharCode(byte)).join(""));
  const lines = base64.replace(/.{64}(?=.)/g, "$&\n");
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
}

export function convertManifestCode(code: string, fetcher = globalThis.fetch) {
  return githubCall("GitHub could not finish creating the app.", async () => {
    const response = await githubFetch(fetcher)(
      `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
      {
        method: "POST",
        headers: { Accept: "application/vnd.github+json", "User-Agent": "carl-agent" },
      },
    );
    if (response.status !== 201) throw new UpstreamError("GitHub rejected the manifest code.");
    const { id, slug, html_url, pem, owner, webhook_secret } = conversion.parse(
      await response.json(),
    );
    return {
      secrets: {
        GITHUB_APP_ID: String(id),
        GITHUB_APP_SLUG: slug,
        GITHUB_APP_PRIVATE_KEY: toPkcs8(pem),
        GITHUB_WEBHOOK_SECRET: webhook_secret,
      },
      appUrl: html_url,
      settingsUrl: appSettings(slug, owner.type === "Organization" ? owner.login : undefined),
    };
  });
}
