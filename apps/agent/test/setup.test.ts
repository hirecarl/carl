import { parseAgentEnv } from "@carl/config";
import { memberId, workspaceId } from "@carl/core";
import { modelOptionValue } from "@carl/slack";
import { signSlackRequest } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ingress } from "../src/ingress.js";
import { modelChoices } from "../src/model-choices.js";
import { selfHostIdentity } from "../src/wiring/knowledge-install.js";
import type { WorkspaceAgent } from "../src/workspace-agent.js";

const network = setupNetwork();
const origin = "https://carl.example.test";
const authUrl = "https://slack.com/api/auth.test";
const anthropicModels = "https://api.anthropic.com/v1/models";
const openaiModels = "https://api.openai.com/v1/models";
const setupEventKey = "setup:slack-event-received";
const setupEventTimeKey = "setup:slack-event-received-at";
const hourMs = 60 * 60_000;
const dayMs = 24 * hourMs;
const weekMs = 7 * dayMs;
const identity = {
  ok: true,
  team_id: "T_PRIVATE_SETUP",
  user_id: "U_PRIVATE_SETUP",
  team: "A private team name",
  user: "A private bot name",
  url: "https://private-team.slack.com/",
};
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
beforeEach(() => {
  network.use(http.all("*", () => HttpResponse.error()));
});
afterEach(() => {
  network.resetHandlers();
  vi.restoreAllMocks();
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

function setupBindings(overrides?: Partial<Env>) {
  return { ...env, SLACK_BOT_TOKEN: `fixture-slack-${crypto.randomUUID()}`, ...overrides };
}

function mockAuth(payload: object = identity) {
  const auth = vi.fn(() => HttpResponse.json(payload));
  network.use(http.post(authUrl, auth));
  return auth;
}

async function setupPage(bindings: Env) {
  const response = await get("/setup", undefined, bindings);
  expect(response.status).toBe(200);
  const page = await response.text();
  const privateValues = [
    bindings.SLACK_BOT_TOKEN,
    bindings.SLACK_SIGNING_SECRET,
    bindings.ANTHROPIC_API_KEY,
    bindings.OPENAI_API_KEY,
    identity.team_id,
    identity.team,
    identity.user_id,
    identity.user,
    identity.url,
  ];
  for (const value of privateValues) if (value) expect(page).not.toContain(value);
  return page;
}

async function sendEvent(payload: object, signature: "signed" | "unsigned", bindings: Env) {
  const body = JSON.stringify(payload);
  const headers =
    signature === "signed"
      ? await signSlackRequest(body, bindings.SLACK_SIGNING_SECRET, Math.floor(Date.now() / 1_000))
      : new Headers();
  const context = createExecutionContext();
  const request = new Request(`${origin}/slack/events`, { method: "POST", body, headers });
  const response = await ingress.fetch(request, bindings, context);
  await waitOnExecutionContext(context);
  return response;
}

function recordedSetupEvent(agent: DurableObjectStub<WorkspaceAgent>) {
  return runInDurableObject(agent, async (_agent, { storage }) => ({
    received: await storage.get<boolean>(setupEventKey),
    receivedAt: await storage.get<number>(setupEventTimeKey),
  }));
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
  mockAuth();
  network.use(http.get(anthropicModels, () => HttpResponse.json({ data: [] })));
  const response = await ingress.request("http://carl.example.test/setup", {}, setupBindings());
  const page = await response.text();
  expect(page).toMatch(/<h2>Status<\/h2>[\s\S]*<h2>Slack<\/h2>/);
  expect(page).toContain("Slack token: <strong>Works</strong>");
  expect(page).toContain("Model key: <strong>Works</strong>");
  expect(page).toContain("Slack events: <strong>None yet</strong>");
  expect(page).toContain(`${origin}/slack/events`);
  expect(page).toContain(`${origin}/slack/interactivity`);
  expect(page).toMatch(/GitHub App:\s*<strong>Not configured<\/strong>/);
  expect(page).toMatch(/Coding sandbox:\s*<strong>Unavailable<\/strong>/);
  expect(page).toMatch(/value="carl-[\da-f]{4}"/);
});

it("lists only the names of missing or invalid configuration settings", async () => {
  const bindings = setupBindings({ SLACK_SIGNING_SECRET: "", GITHUB_APP_ID: "private-invalid" });
  const auth = mockAuth();
  const response = await get("/setup", undefined, bindings);
  expect(response.status).toBe(503);
  const page = await response.text();
  for (const name of ["SLACK_SIGNING_SECRET", "GITHUB_APP_ID"]) {
    expect(page).toContain(`<code>${name}</code>`);
  }
  expect(page).toContain("Settings → Variables and Secrets");
  for (const value of [bindings.SLACK_BOT_TOKEN, bindings.ANTHROPIC_API_KEY, "private-invalid"]) {
    expect(page).not.toContain(value);
  }
  expect(auth).not.toHaveBeenCalled();
});

it("keeps the generic unavailable page for other errors", async () => {
  const bindings = new Proxy(env, {
    get(_target, key) {
      // Read before any route, to keep the address for pages apart.
      if (key === "CARL_PAGES_URL") return "";
      throw new Error("private setup failure");
    },
  });
  const response = await get("/setup", undefined, bindings);
  expect(response.status).toBe(503);
  const page = await response.text();
  expect(page).toContain("Setup unavailable");
  expect(page).not.toMatch(/private setup failure|Missing or invalid settings/);
});

it("skips checks on HEAD, manifest and hosted requests", async () => {
  const auth = mockAuth();
  const bindings = setupBindings();
  const response = await ingress.request(`${origin}/setup`, { method: "HEAD" }, bindings);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("");
  expect((await get("/setup/slack-manifest.json", undefined, bindings)).status).toBe(200);
  expect((await get("/setup", undefined, { ...bindings, CARL_MODE: "hosted" })).status).toBe(404);
  expect(auth).not.toHaveBeenCalled();
});

it.each([
  ["token_revoked", "Rejected by Slack"],
  ["ratelimited", "Could not check"],
])("reports Slack %s without including provider details", async (error, status) => {
  const auth = mockAuth({ ok: false, error, detail: "private provider error" });
  const bindings = setupBindings();
  for (const page of [await setupPage(bindings), await setupPage(bindings)]) {
    expect(page).toContain(`Slack token: <strong>${status}</strong>`);
    expect(page).toContain("Slack events: <strong>Could not check</strong>");
    expect(page).toContain("Model key: <strong>Could not check</strong>");
    expect(page).not.toMatch(/token_revoked|ratelimited|private provider error/);
  }
  expect(auth).toHaveBeenCalledOnce();
});

it.each([
  [401, "Rejected"],
  [500, "Could not check"],
])("reports model API HTTP %s without including the error body", async (status, label) => {
  mockAuth();
  network.use(
    http.get(anthropicModels, () => HttpResponse.text("private model failure", { status })),
  );
  const page = await setupPage(setupBindings());
  expect(page).toContain(`Model key: <strong>${label}</strong>`);
  expect(page).not.toContain("private model failure");
});

it("reports an optional model key that has not been set", async () => {
  mockAuth();
  const model = vi.fn(() => HttpResponse.error());
  network.use(http.get(openaiModels, model));
  const page = await setupPage(setupBindings({ MODEL_PROVIDER: "openai", OPENAI_API_KEY: "" }));
  expect(page).toContain("Model key: <strong>Not set</strong>");
  expect(model).not.toHaveBeenCalled();
});

it("leaves Bedrock unchecked", async () => {
  mockAuth();
  const bindings = setupBindings({
    MODEL_PROVIDER: "bedrock",
    AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock",
  });
  const page = await setupPage(bindings);
  expect(page).toContain("Model key: <strong>Not checked</strong>");
  expect(page).not.toMatch(/Bedrock|fixture-bedrock/);
});

it.each([
  { provider: "anthropic", key: `sk-ant-${"a".repeat(40)}`, url: anthropicModels },
  { provider: "openai", key: `sk-${"o".repeat(40)}`, url: openaiModels },
] as const)("checks the saved $provider key first", async ({ provider, key, url }) => {
  const workspace = workspaceId.parse(`T_SETUP_SAVED_${provider}`);
  mockAuth({ ...identity, team_id: workspace });
  const agent = await getAgentByName(env.WORKSPACE_AGENT, workspace);
  expect(
    await agent.saveModelKey({
      workspaceId: workspace,
      setBy: memberId.parse("U_SETUP_OWNER"),
      input: { provider, key },
    }),
  ).toBe(true);

  const probe = vi.fn((checked: string | null) => {
    return checked === key || checked === `Bearer ${key}`
      ? HttpResponse.json({ data: [] })
      : HttpResponse.json({ error: "private rejected key" }, { status: 401 });
  });
  network.use(
    http.get(url, ({ request }) =>
      probe(request.headers.get("x-api-key") ?? request.headers.get("authorization")),
    ),
  );
  const page = await setupPage(setupBindings({ MODEL_PROVIDER: provider, OPENAI_API_KEY: "" }));
  expect(page).toContain("Model key: <strong>Works</strong>");
  expect(page).not.toContain(key);
  expect(page).not.toContain(workspace);
  expect(probe).toHaveBeenCalledOnce();
});

it("checks the key of the model an admin chose in App Home", async () => {
  const workspace = workspaceId.parse("T_SETUP_CHOSEN_MODEL");
  const setBy = memberId.parse("U_SETUP_OWNER");
  const key = `sk-${"c".repeat(40)}`;
  mockAuth({ ...identity, team_id: workspace });
  const agent = await getAgentByName(env.WORKSPACE_AGENT, workspace);
  await agent.saveModelKey({ workspaceId: workspace, setBy, input: { provider: "openai", key } });
  const { model } = await agent.homeState({ workspaceId: workspace, memberId: setBy });
  const chosen = modelChoices(false, (provider) => provider === "openai")[0];
  if (!chosen) throw new Error("Expected an OpenAI model");
  expect(model.current.provider).toBe("anthropic");
  await agent.setDefaultModel({ workspaceId: workspace, setBy, value: modelOptionValue(chosen) });

  const anthropic = vi.fn(() => HttpResponse.json({ data: [] }));
  network.use(
    http.get(anthropicModels, anthropic),
    http.get(openaiModels, () => HttpResponse.json({}, { status: 401 })),
  );
  expect(await setupPage(setupBindings())).toContain("Model key: <strong>Rejected</strong>");
  expect(anthropic).not.toHaveBeenCalled();
});

it("shares checks across concurrent requests and detects revocation after one minute", async () => {
  const bindings = setupBindings();
  const auth = mockAuth();
  await selfHostIdentity(bindings.SLACK_BOT_TOKEN);
  auth.mockClear();
  const model = vi.fn(() => HttpResponse.json({ data: [] }));
  network.use(http.get(anthropicModels, model));
  const pages = await Promise.all([setupPage(bindings), setupPage(bindings)]);
  for (const page of [...pages, await setupPage(bindings)]) {
    expect(page).toContain("Slack token: <strong>Works</strong>");
  }
  expect(auth).toHaveBeenCalledOnce();
  expect(model).toHaveBeenCalledOnce();

  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 60_001);
  auth.mockImplementation(() => HttpResponse.json({ ok: false, error: "token_revoked" }));
  expect(await setupPage(bindings)).toContain("Slack token: <strong>Rejected by Slack</strong>");
  expect(auth).toHaveBeenCalledTimes(2);
  expect(model).toHaveBeenCalledOnce();
});

it("renders Slack setup and the GitHub form when a model provider hangs", async () => {
  mockAuth();
  const model = vi.fn(() => new Promise<Response>(() => undefined));
  network.use(http.get(anthropicModels, model));
  const page = await setupPage(setupBindings());
  expect(model).toHaveBeenCalledOnce();
  expect(page).toContain("Slack token: <strong>Works</strong>");
  expect(page).toContain("Model key: <strong>Could not check</strong>");
  expect(page).toContain('href="/setup/slack-manifest.json"');
  expect(page).toContain('action="/github/new"');
});

it("records a signed Slack callback for its workspace after acknowledgement", async () => {
  const team = workspaceId.parse("T_SETUP_EVENTS");
  const agent = await getAgentByName(env.WORKSPACE_AGENT, team);
  const payload = { type: "event_callback", team_id: team, event: { type: "future_event" } };
  const bindings = setupBindings({ MODEL_PROVIDER: "openai", OPENAI_API_KEY: "" });
  mockAuth({ ...identity, team_id: team });
  const page = await setupPage(bindings);
  expect(page).toContain("Slack events: <strong>None yet</strong>");
  expect(page).toContain("Request URL in Slack's Event Subscriptions");
  expect(page).not.toContain(team);
  expect((await sendEvent(payload, "unsigned", bindings)).status).toBe(401);
  const challenge = { type: "url_verification", challenge: "fixture-challenge", team_id: team };
  expect(await (await sendEvent(challenge, "signed", bindings)).text()).toBe(challenge.challenge);
  expect(await recordedSetupEvent(agent)).toEqual({ received: undefined, receivedAt: undefined });

  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  expect((await sendEvent(payload, "signed", bindings)).status).toBe(200);
  expect(await recordedSetupEvent(agent)).toEqual({ received: true, receivedAt: now });
  clock.mockReturnValue(now + 60_001);
  const updated = await setupPage(bindings);
  expect(updated).toContain("Slack events: <strong>Received in the last day</strong>");
  expect(updated).not.toContain(team);
});

it.each([
  [0, "Received in the last day"],
  [dayMs, "Received in the last day"],
  [dayMs + 1, "Received in the last week"],
  [weekMs, "Received in the last week"],
  [weekMs + 1, "Last received over a week ago"],
] as const)("shows the Slack event status at %i ms of age", async (age, label) => {
  const team = workspaceId.parse(`T_SETUP_EVENT_AGE_${String(age)}`);
  const agent = await getAgentByName(env.WORKSPACE_AGENT, team);
  const now = Date.now();
  const receivedAt = now - age;
  await runInDurableObject(agent, (_agent, { storage }) =>
    storage.put({ [setupEventKey]: true, [setupEventTimeKey]: receivedAt }),
  );
  vi.spyOn(Date, "now").mockReturnValue(now);
  mockAuth({ ...identity, team_id: team });
  const page = await setupPage(setupBindings({ MODEL_PROVIDER: "openai", OPENAI_API_KEY: "" }));
  expect(page).toContain(`Slack events: <strong>${label}</strong>`);
  const hint = "Request URL in Slack's Event Subscriptions";
  if (age > weekMs) {
    expect(page).toContain("This is normal if nobody has written to Carl.");
    expect(page).toContain(hint);
    expect(page).toContain("signing secret in your");
  } else {
    expect(page).not.toContain(hint);
  }
  for (const value of [team, String(receivedAt), new Date(receivedAt).toISOString()]) {
    expect(page).not.toContain(value);
  }
});

it("shows plain Received for a workspace with only the legacy flag", async () => {
  const team = workspaceId.parse("T_SETUP_EVENT_LEGACY");
  const agent = await getAgentByName(env.WORKSPACE_AGENT, team);
  await runInDurableObject(agent, (_agent, { storage }) => storage.put(setupEventKey, true));
  mockAuth({ ...identity, team_id: team });
  const page = await setupPage(setupBindings({ MODEL_PROVIDER: "openai", OPENAI_API_KEY: "" }));
  expect(page).toContain("Slack events: <strong>Received</strong>");
  expect(page).not.toContain("Request URL in Slack's Event Subscriptions");
  expect(page).not.toContain(team);
});

it("records nothing for a signed event in hosted mode", async () => {
  const team = workspaceId.parse("T_SETUP_HOSTED");
  const bindings = setupBindings({
    CARL_MODE: "hosted",
    SLACK_BOT_TOKEN: "",
    SLACK_TOKEN_ENCRYPTION_KEY: btoa("x".repeat(32)),
    CARL_FEE_BPS: "1000",
  });
  const event = { type: "event_callback", team_id: team, event: { type: "future_event" } };
  expect((await sendEvent(event, "signed", bindings)).status).toBe(200);
  const agent = await getAgentByName(env.WORKSPACE_AGENT, team);
  expect(await recordedSetupEvent(agent)).toEqual({ received: undefined, receivedAt: undefined });
});

it("retries a failed event write and skips more writes until an hour has passed", async () => {
  const team = workspaceId.parse("T_SETUP_EVENTS_RETRY");
  const namespace = env.WORKSPACE_AGENT;
  const agent = await getAgentByName(namespace, team);
  const record = vi
    .fn((receivedAt: number) => agent.recordSetupSlackEvent(receivedAt))
    .mockRejectedValueOnce(new Error("private storage failure"));
  const lookup = vi.fn(namespace.idFromName.bind(namespace));
  const bindings = setupBindings({
    WORKSPACE_AGENT: new Proxy(namespace, {
      get(_target, property) {
        if (property === "idFromName") return lookup;
        if (property === "get") {
          return () => ({
            __unsafe_ensureInitialized: () => Promise.resolve(),
            recordSetupSlackEvent: record,
          });
        }
        return undefined;
      },
    }),
  });
  const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const event = { type: "event_callback", team_id: team, event: { type: "future_event" } };
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  expect((await sendEvent(event, "signed", bindings)).status).toBe(200);
  expect(logs.mock.calls).toEqual([
    ['{"level":"warn","event":"setup.event.record_failed","fields":{"code":"upstream"}}'],
  ]);
  expect((await sendEvent(event, "signed", bindings)).status).toBe(200);
  expect(await recordedSetupEvent(agent)).toEqual({ received: true, receivedAt: now });
  clock.mockReturnValue(now + hourMs - 1);
  expect((await sendEvent(event, "signed", bindings)).status).toBe(200);
  expect(lookup).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(now + hourMs);
  expect((await sendEvent(event, "signed", bindings)).status).toBe(200);
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(await recordedSetupEvent(agent)).toEqual({ received: true, receivedAt: now + hourMs });
});

it("throttles writes in the Durable Object and keeps the newer time", async () => {
  const agent = await getAgentByName(
    env.WORKSPACE_AGENT,
    workspaceId.parse("T_SETUP_EVENT_WRITES"),
  );
  const now = Date.now();
  await agent.recordSetupSlackEvent(now);
  await agent.recordSetupSlackEvent(now + hourMs - 1);
  expect(await recordedSetupEvent(agent)).toEqual({ received: true, receivedAt: now });
  await agent.recordSetupSlackEvent(now + hourMs);
  await agent.recordSetupSlackEvent(now - hourMs);
  expect(await recordedSetupEvent(agent)).toEqual({ received: true, receivedAt: now + hourMs });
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
