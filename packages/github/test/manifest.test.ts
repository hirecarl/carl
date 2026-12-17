import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { convertManifestCode } from "../src/index.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

function conversionWith(pem: string) {
  return vi.fn<typeof fetch>().mockResolvedValue(
    Response.json(
      {
        id: 123,
        slug: "carl-fixture",
        html_url: "https://github.com/apps/carl-fixture",
        owner: { type: "Organization", login: "acme" },
        pem,
        webhook_secret: "fixture-webhook-secret",
      },
      { status: 201 },
    ),
  );
}

it("wraps a GitHub PKCS#1 key as usable PKCS#8", async () => {
  const fetcher = conversionWith(privateKey.export({ format: "pem", type: "pkcs1" }).toString());
  const { secrets, settingsUrl } = await convertManifestCode("fixture-code", fetcher);
  expect(settingsUrl).toBe("https://github.com/organizations/acme/settings/apps/carl-fixture");
  const der = Uint8Array.from(
    atob(secrets.GITHUB_APP_PRIVATE_KEY.split("\n").slice(1, -1).join("")),
    (character) => character.charCodeAt(0),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    true,
    ["sign"],
  );
  const exported = await crypto.subtle.exportKey("pkcs8", key);
  if (!(exported instanceof ArrayBuffer)) throw new Error("Expected an exported PKCS#8 key");
  expect(privateKey.export({ format: "der", type: "pkcs8" }).equals(new Uint8Array(exported))).toBe(
    true,
  );
  const [url, options] = fetcher.mock.calls[0] ?? [];
  expect(url).toBe("https://api.github.com/app-manifests/fixture-code/conversions");
  expect(options?.method).toBe("POST");
  expect(options?.redirect).toBe("manual");
  expect(options?.signal).toBeInstanceOf(AbortSignal);
});

it("preserves PKCS#8 and rejects unsupported PEM labels", async () => {
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const result = await convertManifestCode("fixture-code", conversionWith(pem));
  expect(result.secrets.GITHUB_APP_PRIVATE_KEY === pem).toBe(true);
  await expect(
    convertManifestCode(
      "fixture-code",
      conversionWith(pem.replaceAll("PRIVATE KEY", "ENCRYPTED PRIVATE KEY")),
    ),
  ).rejects.toThrow("GitHub could not finish creating the app");
});
