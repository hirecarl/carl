import { parseAgentEnv } from "@carl/config";
import { setupNetwork } from "@msw/cloudflare";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { ingress } from "../src/ingress.js";

const network = setupNetwork();
const origin = "https://carl.example.test";
const paths = [
  "/setup",
  "/setup/slack-manifest.json",
  "/github/new",
  "/github/created",
  "/github/secrets.json",
];
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const configured = {
  GITHUB_APP_ID: "123",
  GITHUB_APP_SLUG: "carl-fixture",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
};

beforeAll(() => {
  network.enable();
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

async function get(path: string, cookie?: string, bindings = env) {
  const response = await ingress.request(
    `${origin}${path}`,
    {
      headers: cookie ? { Cookie: cookie } : {},
    },
    bindings,
  );
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  return response;
}

async function start() {
  const response = await get("/github/new?org=acme&name=Carl%20%26%20Co");
  expect(response.status).toBe(200);
  const page = await response.text();
  expect(page).toContain("Carl &amp; Co");
  expect(page).toContain("https://github.com/organizations/acme/settings/apps/new?state=");
  expect(page).toContain("&quot;pull_requests&quot;:&quot;write&quot;");
  expect(page).toContain("&quot;active&quot;:true");
  expect(page).toContain(
    "&quot;default_events&quot;:[&quot;issues&quot;,&quot;pull_request&quot;]",
  );
  const [cookie] = response.headers.getSetCookie();
  expect(cookie).toMatch(/Max-Age=3600.*Path=\/github.*HttpOnly.*Secure.*SameSite=Lax/);
  const pair = cookie?.split(";")[0];
  const state = /\?state=([\w.-]+)/.exec(page)?.[1];
  if (!pair || !state) throw new Error("Expected a state cookie and form action");
  return { pair, state };
}

it("serves the setup status and HTTPS Slack request URLs", async () => {
  const response = await ingress.request("http://carl.example.test/setup", {}, env);
  const page = await response.text();
  expect(page).toContain(`${origin}/slack/events`);
  expect(page).toContain(`${origin}/slack/interactivity`);
  expect(page).toMatch(/GitHub App:\s*<strong>Not configured<\/strong>/);
  expect(page).toMatch(/Coding sandbox:\s*<strong>Unavailable<\/strong>/);
  expect(page).toMatch(/value="carl-[\da-f]{4}"/);
});

it("rejects an invalid organization and hides the form when already configured", async () => {
  expect((await get("/github/new?org=bad%2Flogin")).status).toBe(400);
  const bindings = { ...env, ...configured };
  const response = await get("/github/new", undefined, bindings);
  const page = await response.text();
  expect(page).toContain("already configured");
  expect(page).not.toContain("<form");
  expect(response.headers.getSetCookie()).toEqual([]);
  const status = await (await get("/setup", undefined, bindings)).text();
  expect(status).toMatch(/GitHub App:\s*<strong>Configured<\/strong>/);
  expect(status.includes(configured.GITHUB_APP_SLUG)).toBe(false);
});

it.each(paths)("returns 404 for %s in hosted mode", async (path) => {
  expect((await get(path, undefined, { ...env, CARL_MODE: "hosted" })).status).toBe(404);
});

it("rejects a state mismatch or forgery before calling GitHub", async () => {
  const convert = vi.fn(() => HttpResponse.error());
  network.use(http.post("https://api.github.com/app-manifests/:code/conversions", convert));
  const { pair, state } = await start();
  const forged = state.replace(/\.[\w-]+$/, `.${"A".repeat(43)}`);
  expect((await get("/github/created?code=fixture-code&state=mismatch", pair)).status).toBe(400);
  expect(
    (await get(`/github/created?code=fixture-code&state=${forged}`, pair.replace(state, forged)))
      .status,
  ).toBe(400);
  expect(convert).not.toHaveBeenCalled();
});

it("shows recovery instructions when GitHub rejects a verified manifest callback", async () => {
  const convert = vi.fn(() => HttpResponse.json({ message: "Conversion failed" }, { status: 422 }));
  network.use(http.post("https://api.github.com/app-manifests/:code/conversions", convert));
  const { pair, state } = await start();
  const response = await get(`/github/created?code=fixture-code&state=${state}`, pair);

  expect(convert).toHaveBeenCalledOnce();
  expect(response.status).toBe(502);
  const page = await response.text();
  expect(page).toContain("single-use");
  expect(page).toContain('href="https://github.com/settings/apps"');
  expect(page).toContain('href="/setup"');
  expect(page).toContain("openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem");
  for (const name of Object.keys(configured)) expect(page).toContain(name);
  expect(page).toContain("<strong>Active</strong> and set a new webhook secret");
  expect(page).toContain("subscribe to <strong>Issues</strong>");
  expect(page).toContain("<strong>Pull requests</strong>");
  expect(page).toContain("Set the same secret as");
  expect(page).toContain("<code>GITHUB_WEBHOOK_SECRET</code> on the agent Worker");
  expect(page.includes("fixture-code") || page.includes(state)).toBe(false);
  expect(response.headers.getSetCookie()).toEqual([expect.stringContaining("Max-Age=0")]);
});

it.each([2048, 4096])(
  "downloads the encrypted PKCS#8 secrets for a %s-bit RSA key",
  async (bits) => {
    const key =
      bits === 2048 ? privateKey : generateKeyPairSync("rsa", { modulusLength: bits }).privateKey;
    const pem = key.export({ format: "pem", type: "pkcs1" }).toString();
    const convert = vi.fn();
    network.use(
      http.post("https://api.github.com/app-manifests/fixture-code/conversions", ({ request }) => {
        convert();
        expect(request.headers.has("authorization")).toBe(false);
        return HttpResponse.json(
          {
            id: 123,
            slug: "carl-fixture",
            html_url: "https://github.com/apps/carl-fixture",
            owner: { type: "Organization", login: "acme" },
            pem,
            webhook_secret: "fixture-webhook-secret",
            client_secret: "fixture-client-secret",
          },
          { status: 201 },
        );
      }),
    );
    const { pair, state } = await start();
    const created = await get(`/github/created?code=fixture-code&state=${state}`, pair);
    expect(created.status).toBe(200);
    expect(convert).toHaveBeenCalledOnce();
    const page = await created.text();
    expect(page).toContain("carl-fixture</a> (ID 123)");
    expect(page).toContain("https://github.com/apps/carl-fixture/installations/new");
    expect(page).toContain("https://github.com/organizations/acme/settings/apps/carl-fixture");
    expect(page).not.toMatch(/PRIVATE KEY|fixture-webhook-secret|fixture-client-secret/);

    const [stateClear, ...sealedCookies] = created.headers.getSetCookie();
    expect(stateClear).toContain("Max-Age=0");
    expect(sealedCookies).toHaveLength(bits === 2048 ? 1 : 2);
    for (const sealed of sealedCookies) {
      expect(sealed).toMatch(/Max-Age=600.*Path=\/github.*HttpOnly.*Secure.*SameSite=Strict/);
      expect(sealed.length).toBeLessThan(4096);
      expect(sealed.includes("PRIVATE KEY")).toBe(false);
    }
    const cookieHeader = sealedCookies.map((cookie) => cookie.split(";")[0]).join("; ");
    const download = await get("/github/secrets.json", cookieHeader);
    expect(download.headers.get("Content-Disposition")).toBe(
      'attachment; filename="carl-github-secrets.json"',
    );
    const clear = download.headers.getSetCookie();
    expect(clear).toHaveLength(sealedCookies.length);
    for (const cookie of clear) {
      expect(cookie).toMatch(/carl-github-secrets(?:-tail)?=; Max-Age=0.*Path=\/github/);
    }
    const payload = z.record(z.string(), z.string()).parse(await download.json());
    const parsed = parseAgentEnv({ ...env, ...payload });
    expect(Object.keys(payload)).toEqual([...Object.keys(configured), "GITHUB_WEBHOOK_SECRET"]);
    expect(parsed.GITHUB_WEBHOOK_SECRET).toBe("fixture-webhook-secret");
    expect(parsed.GITHUB_APP_ID).toBe(configured.GITHUB_APP_ID);
    expect(parsed.GITHUB_APP_SLUG).toBe(configured.GITHUB_APP_SLUG);
    expect(
      parsed.GITHUB_APP_PRIVATE_KEY ===
        key.export({ format: "pem", type: "pkcs8" }).toString().trim(),
    ).toBe(true);
    expect((await get("/github/secrets.json")).status).toBe(404);
  },
  15_000,
);
