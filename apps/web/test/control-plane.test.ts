import { createHash } from "node:crypto";
import { D1LedgerRepository } from "@carl/billing";
import { parseWebEnv } from "@carl/config";
import {
  memberId,
  microUsd,
  orgId,
  reservationId,
  schedulePrompt,
  taskId,
  workspaceId,
} from "@carl/core";
import type { AuditRow } from "@carl/core";
import { createDb } from "@carl/db";
import { providerKeySavedNotice } from "@carl/slack";
import {
  signStripeWebhook,
  stripeInvoiceEvent,
  stripePlanCheckoutEvent,
  stripeSubscription,
  stripeSubscriptionEvent,
} from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { createElement } from "react";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  RouterContextProvider,
  StaticRouter,
  StaticRouterProvider,
} from "react-router";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { servicesContext } from "../app/context.js";
import Dashboard from "../app/routes/dashboard.js";
import ActivityLog, { loader as auditLoader } from "../app/routes/activity-log.js";
import { loader as auditCsvLoader } from "../app/routes/activity-log-csv.js";
import ConnectionDetail from "../app/routes/connection.js";
import { action as memoryAction, loader as memoryLoader } from "../app/routes/memory.js";
import Schedules from "../app/routes/schedules.js";
import { loader as modelLoader } from "../app/routes/model.js";
import Skill from "../app/routes/skill.js";
import ApiTokens from "../app/routes/api.js";
import Skills from "../app/routes/skills.js";
import Pages from "../app/routes/pages.js";
import { activityPage } from "../src/activity.js";
import { createWebAuth } from "../src/auth.js";
import { authForm } from "../src/auth-form.js";
import { wireWeb } from "../src/index.js";
import { connectionPage, connectionsAction, connectionsPage } from "../src/connections.js";
import type { ConnectionsBinding } from "../src/connections-binding.js";
import {
  schedulesAction,
  schedulesPage,
  settingsAction,
  settingsPage,
} from "../src/dashboard-settings.js";
import { newTaskAction, newTaskPage, readyMadePage } from "../src/new-task.js";
import { appPage, overviewPage, usagePage } from "../src/page-data.js";
import { usageCsv } from "../src/usage-csv.js";
import { readyMadeTasks, repeats } from "../src/ready-made-tasks.js";
import { apiAction, apiPage } from "../src/api-tokens.js";
import { skillPage, skillsAction, skillsPage } from "../src/skills.js";
import { openPage, signInToPage } from "../src/open-page.js";
import { pagesAction, pagesPage } from "../src/pages.js";
import { webServices } from "../src/services.js";

const origin = "https://example.test";
const network = setupNetwork();
const access = "xoxp-fixture";
const identityToken = "slack-id-token-fixture";
const botToken = "xoxb-fixture";
const webhookPath = "/webhooks/stripe";
const app = wireWeb((request, services) => {
  const { pathname } = new URL(request.url);
  if (request.method === "POST") {
    if (pathname === "/" && new URL(request.url).searchParams.has("index")) {
      return authForm(request, services(), "signIn");
    }
  }
  return new Response(null, { status: 404 });
});
const cookiePairs = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

function send(path: string, init?: RequestInit, context?: ExecutionContext) {
  return app.fetch(new Request(new URL(path, origin), init), env, context);
}

beforeAll(() => {
  network.enable();
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

// Sign-in is rate limited per IP, so each started sign-in comes from its own address.
let signInAddress = 0;
const nextSignInIp = () => `2001:db8:${(signInAddress += 1).toString(16)}::1`;

function postSignInForm(headers: Record<string, string>) {
  return send("/?index", { method: "POST", headers: { Origin: origin, ...headers } });
}

async function startSignIn(cookie = "") {
  const response = await postSignInForm({ Cookie: cookie, "cf-connecting-ip": nextSignInIp() });
  expect(response.status).toBe(303);
  const authorization = new URL(response.headers.get("Location") ?? "");
  expect(authorization.origin + authorization.pathname).toBe(
    "https://slack.com/openid/connect/authorize",
  );
  expect(authorization.searchParams.get("scope")).toBe("openid profile email");
  expect(authorization.searchParams.get("redirect_uri")).toBe(`${origin}/api/auth/callback/slack`);
  const state = authorization.searchParams.get("state");
  if (!state) throw new Error("Expected Slack sign-in state");
  return { state, cookie: cookiePairs(response) };
}

async function signIn(name: string, priorCookie?: string, idToken = identityToken) {
  network.use(
    http.post("https://slack.com/api/openid.connect.token", () =>
      HttpResponse.json({
        ok: true,
        access_token: access,
        id_token: idToken,
        token_type: "Bearer",
        scope: "openid,profile,email",
      }),
    ),
    http.get("https://slack.com/api/openid.connect.userInfo", () =>
      HttpResponse.json({
        ok: true,
        "https://slack.com/user_id": `U${name}`,
        email: `${name}@example.test`,
        email_verified: true,
        name,
      }),
    ),
  );
  const attempt = await startSignIn(priorCookie);
  const query = new URLSearchParams({ state: attempt.state, code: "slack-code-fixture" });
  const callback = await send(`/api/auth/callback/slack?${query.toString()}`, {
    headers: { Cookie: attempt.cookie, "cf-connecting-ip": "192.0.2.4" },
  });
  expect(callback.status).toBe(302);
  expect(new URL(callback.headers.get("Location") ?? "", origin).pathname).toBe("/app");
  expect(callback.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");

  const cookie = cookiePairs(callback);
  const session = await webServices(env, Date.now).auth.session(new Headers({ Cookie: cookie }));
  if (!session?.org) throw new Error("Expected a session with an organization");
  return { cookie, org: session.org.id };
}

function startCheckout(
  cookie: string,
  pack: string,
  requestOrigin = origin,
  country = "US",
  billingCountry = "US",
) {
  return send("/billing/checkout", {
    method: "POST",
    headers: { Origin: requestOrigin, Cookie: cookie, "cf-ipcountry": country },
    body: new URLSearchParams({ pack, billingCountry }),
  });
}

async function startInstall(session: { cookie: string }, learn = false) {
  const response = await send("/slack/install", {
    headers: { Cookie: session.cookie, ...(learn && { Origin: origin }) },
    ...(learn && { method: "POST", body: new URLSearchParams({ channel_learning: "allow" }) }),
  });
  expect(response.status).toBe(learn ? 303 : 302);
  const url = new URL(response.headers.get("Location") ?? "");
  expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
  expect(url.searchParams.get("redirect_uri")).toBe(`${origin}/slack/oauth/callback`);
  expect(response.headers.getSetCookie()[0]).toMatch(
    /^(?=.*Path=\/slack)(?=.*HttpOnly)(?=.*Secure)(?=.*SameSite=Lax)(?=.*Max-Age=600)carl_slack_install=/,
  );
  const state = url.searchParams.get("state");
  if (!state) throw new Error("Expected Slack install state");
  return { state, cookie: `${session.cookie}; ${cookiePairs(response)}` };
}

function installCallback(
  cookie: string,
  state: string,
  result = "code=fixture-install",
  context?: ExecutionContext,
) {
  return send(
    `/slack/oauth/callback?state=${state}&${result}`,
    { headers: { Cookie: cookie } },
    context,
  );
}

it("returns failed Slack sign-ins to the home page and accepts a fresh sign-in with an old state cookie", async () => {
  const abandoned = await startSignIn();
  const cancelled = await startSignIn(abandoned.cookie);
  expect(cancelled.state).not.toBe(abandoned.state);
  const query = new URLSearchParams({ state: cancelled.state, error: "access_denied" });
  for (const [suffix, cookie] of [
    ["", ""],
    [`?${query.toString()}`, cancelled.cookie],
  ] as const) {
    const failed = await send(`/api/auth/callback/slack${suffix}`, { headers: { Cookie: cookie } });
    expect(failed.status).toBe(302);
    const location = new URL(failed.headers.get("Location") ?? "", origin);
    expect(location.pathname).toBe("/");
    expect(location.searchParams.get("error")).toBe("signin");
  }
  expect((await signIn("Retry", abandoned.cookie)).org).toEqual(expect.any(String));
});

it("limits sign-in attempts per visitor IP across the form and the auth API", async () => {
  const ip = "203.0.113.10";
  for (let attempt = 0; attempt < 10; attempt += 1) {
    expect((await postSignInForm({ "cf-connecting-ip": ip })).status).toBe(303);
  }
  const refused = await postSignInForm({ "cf-connecting-ip": ip });
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
  const api = await send("/api/auth/sign-in/social", {
    method: "POST",
    headers: { Origin: origin, "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ provider: "slack", callbackURL: "/app" }),
  });
  expect(api.status).toBe(429);
  // The counts live in D1, so every Worker isolate sees them.
  expect(
    await env.DB.prepare("SELECT count FROM rate_limit WHERE key LIKE ?")
      .bind(`${ip}%`)
      .first("count"),
  ).toBe(10);
  expect((await postSignInForm({ "cf-connecting-ip": "203.0.113.11" })).status).toBe(303);
});

it("keys the sign-in limit on the edge's visitor IP only when its secret matches", async () => {
  const edge = "2a06:98c0:3600::1";
  const secret = "edge-secret-fixture";
  for (let visitor = 0; visitor < 12; visitor += 1) {
    const response = await postSignInForm({
      "cf-connecting-ip": edge,
      "x-edge-secret": secret,
      "x-visitor-ip": `198.51.100.${String(visitor + 1)}`,
    });
    expect(response.status).toBe(303);
  }
  // A wrong secret from a visitor's own address: the forged X-Visitor-IP is ignored.
  const forged = (visitor: number) =>
    postSignInForm({
      "cf-connecting-ip": "203.0.113.20",
      "x-edge-secret": "wrong",
      "x-visitor-ip": `198.51.100.${String(visitor + 100)}`,
    });
  for (let visitor = 0; visitor < 10; visitor += 1)
    expect((await forged(visitor)).status).toBe(303);
  expect((await forged(10)).status).toBe(429);
});

it("fails open with a warning when the edge forwards sign-ins with a secret that does not match", async () => {
  const warn = vi.spyOn(globalThis.console, "error");
  for (let visitor = 0; visitor < 12; visitor += 1) {
    const response = await postSignInForm({
      "cf-connecting-ip": "2a06:98c0:3600::103",
      "x-edge-secret": "rotated",
      "x-visitor-ip": `198.51.100.${String(visitor + 200)}`,
    });
    expect(response.status).toBe(303);
  }
  expect(
    warn.mock.calls.filter(([line]) =>
      String(line).includes("auth_rate_limit_skipped_unverified_edge"),
    ),
  ).toHaveLength(12);
  warn.mockRestore();
});

it("never rate limits Slack returning a visitor to the sign-in callback", async () => {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const response = await send("/api/auth/callback/slack?error=access_denied", {
      headers: { "cf-connecting-ip": "203.0.113.30" },
    });
    expect(response.status).toBe(302);
  }
});

it("provisions a single owner organization with zero credits and seals the Slack OAuth tokens", async () => {
  const first = await signIn("Ada");
  const again = await signIn("Ada");
  expect(again.org).toBe(first.org);
  const row = await env.DB.prepare(
    "SELECT organization.name, member.role, orgs.id FROM orgs JOIN organization USING (id) JOIN member ON member.organization_id = orgs.id WHERE orgs.id = ?",
  )
    .bind(first.org)
    .first();
  expect(row).toEqual({ id: first.org, name: "Ada's team", role: "owner" });
  expect(await new D1LedgerRepository(env.DB).balance(first.org)).toBe(0);
  expect(
    await env.DB.prepare("SELECT count(*) AS total FROM member WHERE organization_id = ?")
      .bind(first.org)
      .first("total"),
  ).toBe(1);
  const tokens = await env.DB.prepare("SELECT access_token, id_token FROM account").first();
  expect(tokens).not.toBeNull();
  expect(typeof tokens?.access_token).toBe("string");
  expect(typeof tokens?.id_token).toBe("string");
  expect(JSON.stringify(tokens)).not.toContain(access);
  expect(JSON.stringify(tokens)).not.toContain(identityToken);
  expect(await env.DB.prepare("SELECT ip_address FROM session").first("ip_address")).toBe(
    "192.0.2.4",
  );

  const signOut = await send("/app/sign-out", {
    method: "POST",
    headers: { Origin: origin, Cookie: again.cookie },
  });
  expect(signOut.status).toBe(303);
  expect(signOut.headers.get("Location")).toBe("/");
  expect((await startCheckout(again.cookie, "25000000")).headers.get("Location")).toBe("/");
});

it("creates the matching billing row for an organization created through the plugin", async () => {
  const signedIn = await signIn("Plugin");
  const db = createDb(env.DB);
  const auth = createWebAuth(db, parseWebEnv(env), Date.now);
  const { user } =
    (await auth.api.getSession({
      headers: new Headers({ Cookie: signedIn.cookie }),
      query: { disableRefresh: true },
    })) ?? {};
  if (!user) throw new Error("Expected Better Auth user");
  const created = await auth.api.createOrganization({
    body: { userId: user.id, name: "Other team", slug: "other-team" },
  });
  const id = created.id;
  expect(id).toEqual(expect.any(String));
  expect(await env.DB.prepare("SELECT id FROM orgs WHERE id = ?").bind(id).first("id")).toBe(id);
});

it("requires a session, a known pack and the site's Origin for checkout", async () => {
  const guest = await startCheckout("", "25000000");
  expect(guest.status).toBe(303);
  expect(guest.headers.get("Location")).toBe("/");
  const { cookie } = await signIn("Buyer");
  expect((await startCheckout(cookie, "20000000")).headers.get("Location")).toBe(
    "/app/billing?error=amount#credits",
  );
  expect((await startCheckout(cookie, "25000000", "https://other.example.test")).status).toBe(403);
});

it("creates one customer and credits a paid Checkout session once", async () => {
  const { cookie, org } = await signIn("Stripe");
  const customerKeys: (string | null)[] = [];
  const checkoutKeys: (string | null)[] = [];
  const sessions: {
    id: string;
    client_reference_id: string;
    amount_subtotal: number;
    currency: string;
    payment_status: string;
    object: string;
    url: string;
  }[] = [];
  network.use(
    http.post("https://api.stripe.com/v1/customers", async ({ request }) => {
      const fields = await request.formData();
      expect(fields.get("email")).toBe("stripe@example.test");
      expect(fields.get("metadata[org_id]")).toBe(org);
      customerKeys.push(request.headers.get("Idempotency-Key"));
      return HttpResponse.json({ id: "cus_fixture" });
    }),
    http.get("https://api.stripe.com/v1/customers/cus_fixture", () =>
      HttpResponse.json({ id: "cus_fixture", object: "customer", address: null }),
    ),
    http.post("https://api.stripe.com/v1/checkout/sessions", async ({ request }) => {
      const fields = await request.formData();
      expect(Object.fromEntries(fields)).toEqual({
        mode: "payment",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": "2500",
        "line_items[0][price_data][product_data][name]": "HireCarl.com credits ($25)",
        "line_items[0][price_data][product_data][metadata][product]": "carl",
        client_reference_id: org,
        customer: "cus_fixture",
        "adaptive_pricing[enabled]": "false",
        billing_address_collection: "required",
        "customer_update[address]": "auto",
        "payment_intent_data[setup_future_usage]": "off_session",
        "payment_intent_data[statement_descriptor_suffix]": "HIRECARL.COM",
        "payment_intent_data[metadata][org_id]": org,
        "payment_intent_data[metadata][product]": "carl",
        "payment_intent_data[metadata][ip_country]": "US",
        "metadata[org_id]": org,
        "metadata[product]": "carl",
        "metadata[ip_country]": "US",
        success_url: `${origin}/app/billing?checkout=success#credits`,
        cancel_url: `${origin}/app/billing?checkout=cancelled#credits`,
      });
      const clientReference = fields.get("client_reference_id");
      const currency = fields.get("line_items[0][price_data][currency]");
      if (typeof clientReference !== "string" || typeof currency !== "string") {
        throw new Error("Expected a Stripe Checkout reference and currency");
      }
      checkoutKeys.push(request.headers.get("Idempotency-Key"));
      const id = `cs_fixture_${String(sessions.length + 1)}`;
      const session = {
        id,
        object: "checkout.session",
        client_reference_id: clientReference,
        amount_subtotal: Number(fields.get("line_items[0][price_data][unit_amount]")),
        currency,
        payment_status: "unpaid",
        metadata: { product: "carl" },
        url: `https://checkout.stripe.com/c/pay/${id}`,
      };
      sessions.push(session);
      return HttpResponse.json(session);
    }),
  );
  for (const number of [1, 2]) {
    const response = await startCheckout(cookie, "25000000");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(
      `https://checkout.stripe.com/c/pay/cs_fixture_${String(number)}`,
    );
  }
  expect(customerKeys).toEqual([`carl-customer:${org}`]);
  expect(checkoutKeys).toEqual([expect.any(String), expect.any(String)]);
  expect(new Set(checkoutKeys).size).toBe(2);

  const ledger = new D1LedgerRepository(env.DB);
  expect(await ledger.balance(org)).toBe(0);
  for (const eventId of ["evt_paid", "evt_replayed_session"]) {
    const payload = {
      id: eventId,
      type: "checkout.session.completed",
      data: { object: { ...sessions[0], payment_status: "paid" } },
    };
    const delivery = await signStripeWebhook(`${origin}${webhookPath}`, payload, "whsec_fixture");
    expect((await app.fetch(delivery, env)).status).toBe(200);
  }
  expect(await ledger.balance(org)).toBe(25_000_000);
  expect(await ledger.entries(org, {})).toHaveLength(1);
  const attempts = await env.DB.prepare(
    "SELECT outcome, ip_country, stripe_session_id FROM checkout_attempts WHERE org_id = ? ORDER BY stripe_session_id",
  )
    .bind(org)
    .all();
  expect(attempts.results).toEqual([
    { outcome: "created", ip_country: "US", stripe_session_id: "cs_fixture_1" },
    { outcome: "created", ip_country: "US", stripe_session_id: "cs_fixture_2" },
  ]);
});

it("refuses checkout from a UAE IP or UAE billing address before creating a session", async () => {
  const { cookie, org } = await signIn("Region");
  let address: { country: string } | null = null;
  const sessionsCreated: string[] = [];
  network.use(
    http.post("https://api.stripe.com/v1/customers", () => HttpResponse.json({ id: "cus_region" })),
    http.get("https://api.stripe.com/v1/customers/cus_region", () =>
      HttpResponse.json({ id: "cus_region", object: "customer", address }),
    ),
    http.post("https://api.stripe.com/v1/checkout/sessions", () => {
      sessionsCreated.push("created");
      return HttpResponse.json({
        id: "cs_region",
        url: "https://checkout.stripe.com/c/pay/cs_region",
      });
    }),
  );

  const fromIp = await startCheckout(cookie, "10000000", origin, "ae");
  expect(fromIp.status).toBe(303);
  expect(fromIp.headers.get("Location")).toBe("/app/billing?error=region#credits");

  address = { country: "AE" };
  const fromBilling = await startCheckout(cookie, "10000000", origin, "GB");
  expect(fromBilling.headers.get("Location")).toBe("/app/billing?error=region#credits");
  expect(sessionsCreated).toEqual([]);

  // A UAE card used from another country with a non-UAE billing address is allowed.
  address = { country: "GB" };
  const allowed = await startCheckout(cookie, "10000000", origin, "GB");
  expect(allowed.headers.get("Location")).toBe("https://checkout.stripe.com/c/pay/cs_region");

  const attempts = await env.DB.prepare(
    "SELECT outcome, ip_country, billing_country FROM checkout_attempts WHERE org_id = ? ORDER BY created_at, rowid",
  )
    .bind(org)
    .all();
  expect(attempts.results).toEqual([
    { outcome: "blocked_ip_country", ip_country: "AE", billing_country: null },
    { outcome: "blocked_billing_country", ip_country: "GB", billing_country: "AE" },
    { outcome: "created", ip_country: "GB", billing_country: "GB" },
  ]);
});

function startCustomCheckout(cookie: string, amount: string, country = "US") {
  return send("/billing/checkout", {
    method: "POST",
    headers: { Origin: origin, Cookie: cookie, "cf-ipcountry": country },
    body: new URLSearchParams({ amount, billingCountry: "US" }),
  });
}

it("accepts any whole-dollar custom amount in range and keeps the UAE block", async () => {
  const { cookie, org } = await signIn("Custom");
  const amounts: string[] = [];
  let address: { country: string } | null = null;
  network.use(
    http.post("https://api.stripe.com/v1/customers", () => HttpResponse.json({ id: "cus_custom" })),
    http.get("https://api.stripe.com/v1/customers/cus_custom", () =>
      HttpResponse.json({ id: "cus_custom", object: "customer", address }),
    ),
    http.post("https://api.stripe.com/v1/checkout/sessions", async ({ request }) => {
      const fields = await request.formData();
      amounts.push(fields.get("line_items[0][price_data][unit_amount]") as string);
      expect(fields.get("payment_intent_data[setup_future_usage]")).toBe("off_session");
      const id = `cs_custom_${String(amounts.length)}`;
      return HttpResponse.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    }),
  );

  for (const bad of ["4", "9", "501", "12.5", "-5", "abc", "", "0", "007", "1e2"]) {
    expect((await startCustomCheckout(cookie, bad)).headers.get("Location")).toBe(
      "/app/billing?error=amount#credits",
    );
  }
  const both = await send("/billing/checkout", {
    method: "POST",
    headers: { Origin: origin, Cookie: cookie, "cf-ipcountry": "US" },
    body: new URLSearchParams({ amount: "37", pack: "10000000" }),
  });
  expect(both.headers.get("Location")).toBe("/app/billing?error=amount#credits");
  expect(amounts).toEqual([]);

  for (const ok of ["10", "37", "500"]) {
    const response = await startCustomCheckout(cookie, ok);
    expect(response.headers.get("Location")).toMatch(
      /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_custom_/,
    );
  }
  expect(amounts).toEqual(["1000", "3700", "50000"]);

  expect((await startCustomCheckout(cookie, "37", "AE")).headers.get("Location")).toBe(
    "/app/billing?error=region#credits",
  );
  address = { country: "AE" };
  expect((await startCustomCheckout(cookie, "37", "GB")).headers.get("Location")).toBe(
    "/app/billing?error=region#credits",
  );
  expect(amounts).toHaveLength(3);
  const blocked = await env.DB.prepare(
    "SELECT outcome FROM checkout_attempts WHERE org_id = ? AND outcome LIKE 'blocked%' ORDER BY rowid",
  )
    .bind(org)
    .all();
  expect(blocked.results.map((row) => row.outcome)).toEqual([
    "blocked_ip_country",
    "blocked_billing_country",
  ]);
});

it("refunds and never credits a paid session with a UAE billing address", async () => {
  const { org } = await signIn("Refund");
  const refunds: Record<string, unknown>[] = [];
  network.use(
    http.post("https://api.stripe.com/v1/refunds", async ({ request }) => {
      refunds.push(Object.fromEntries(await request.formData()));
      return HttpResponse.json({ id: "re_fixture", object: "refund" });
    }),
  );
  const payload = {
    id: "evt_uae_billing",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_uae",
        object: "checkout.session",
        client_reference_id: org,
        amount_subtotal: 1000,
        currency: "usd",
        payment_status: "paid",
        payment_intent: "pi_uae",
        metadata: { product: "carl" },
        customer_details: { address: { country: "AE" } },
      },
    },
  };
  const delivery = await signStripeWebhook(`${origin}${webhookPath}`, payload, "whsec_fixture");
  expect((await app.fetch(delivery, env)).status).toBe(200);
  expect(refunds).toEqual([
    {
      payment_intent: "pi_uae",
      "metadata[reason]": "blocked_billing_country",
      "metadata[billing_country]": "AE",
    },
  ]);
  expect(await new D1LedgerRepository(env.DB).balance(org)).toBe(0);
});

it("rejects missing or mismatched state, another session, a member and cancelled consent", async () => {
  const owner = await signIn("Installer");
  const install = await startInstall(owner);
  const missing = await installCallback(owner.cookie, install.state);
  expect(missing.headers.get("Location")).toBe("/app?error=slack-state");
  expect(missing.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect((await installCallback(install.cookie, crypto.randomUUID())).headers.get("Location")).toBe(
    "/app?error=slack-state",
  );
  const differentSession = await signIn("Installer");
  const stateCookie = install.cookie.slice(owner.cookie.length);
  expect(
    (await installCallback(differentSession.cookie + stateCookie, install.state)).headers.get(
      "Location",
    ),
  ).toBe("/app?error=slack-state");
  expect(
    (await installCallback(install.cookie, install.state, "error=access_denied")).headers.get(
      "Location",
    ),
  ).toBe("/app?error=slack-denied");

  await env.DB.prepare("UPDATE member SET role = 'member' WHERE organization_id = ?")
    .bind(owner.org)
    .run();
  expect(
    (await send("/slack/install", { headers: { Cookie: owner.cookie } })).headers.get("Location"),
  ).toBe("/app?error=not-allowed");
  expect((await installCallback(install.cookie, install.state)).headers.get("Location")).toBe(
    "/app?error=not-allowed",
  );
});

function mockSlackInstall(teamId: string, post: () => Response, learning = false) {
  network.use(
    http.post("https://slack.com/api/oauth.v2.access", async ({ request }) => {
      const fields = await request.formData();
      expect(fields.get("code")).toBe("fixture-install");
      expect(fields.get("redirect_uri")).toBe(`${origin}/slack/oauth/callback`);
      return HttpResponse.json({
        ok: true,
        app_id: "ACARL",
        access_token: botToken,
        token_type: "bot",
        bot_user_id: "UBOT",
        team: { id: teamId, name: "Workshop" },
        authed_user: { id: "UOWNER" },
        scope: learning ? "chat:write,im:write,channels:read,channels:join" : "chat:write,im:write",
      });
    }),
    http.post("https://slack.com/api/conversations.open", async ({ request }) => {
      expect(request.headers.get("authorization")).toBe(`Bearer ${botToken}`);
      expect((await request.formData()).get("users")).toBe("UOWNER");
      return HttpResponse.json({ ok: true, channel: { id: "DDIRECT" } });
    }),
    http.post("https://slack.com/api/chat.postMessage", async ({ request }) => {
      expect(request.headers.get("authorization")).toBe(`Bearer ${botToken}`);
      const fields = await request.formData();
      expect(fields.get("channel")).toBe("DDIRECT");
      expect(fields.get("text")).toContain("Hi <@UOWNER>! Carl is set up in *Workshop*.");
      if (learning) expect(fields.get("text")).toContain("Pick the channels I should learn from");
      return post();
    }),
  );
}

it("links an installation, welcomes the installer once and prevents another org from taking it", async () => {
  const owner = await signIn("SlackOwner");
  const other = await signIn("SlackOther");
  const post = vi.fn(() => HttpResponse.json({ ok: true }));
  mockSlackInstall("TWORK", post);
  const install = await startInstall(owner);
  const context = createExecutionContext();
  const waitUntil = vi.spyOn(context, "waitUntil");
  const response = await installCallback(install.cookie, install.state, undefined, context);
  const installed = "/app?installed=1&app=ACARL&team=TWORK";
  expect(response.headers.get("Location")).toBe(installed);
  expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect(waitUntil).toHaveBeenCalledOnce();
  await waitOnExecutionContext(context);
  expect(post).toHaveBeenCalledOnce();

  const reinstall = await startInstall(owner);
  expect((await installCallback(reinstall.cookie, reinstall.state)).headers.get("Location")).toBe(
    installed,
  );
  const duplicate = await startInstall(other);
  expect((await installCallback(duplicate.cookie, duplicate.state)).headers.get("Location")).toBe(
    "/app?error=slack-conflict",
  );
  expect(post).toHaveBeenCalledOnce();
  const row = await env.DB.prepare("SELECT * FROM slack_installations WHERE team_id = ?")
    .bind("TWORK")
    .first();
  expect(row).toMatchObject({
    org_id: owner.org,
    team_name: "Workshop",
  });
  expect(row?.welcomed_at).toEqual(expect.any(Number));
  expect(row?.bot_token_sealed).toMatch(/^v1\./);
  expect(JSON.stringify(row)).not.toContain(botToken);
  for (const [identity, count] of [
    [owner, 1],
    [other, 0],
  ] as const) {
    const page = await appPage(
      new Request(origin + installed, { headers: { Cookie: identity.cookie } }),
      webServices(env, Date.now),
    );
    if (page instanceof Response) throw new Error("Expected dashboard data");
    expect(page.active?.workspaces).toHaveLength(count);
    expect(page.slackUrl).toBe(
      count ? "https://slack.com/app_redirect?app=ACARL&team=TWORK" : undefined,
    );
  }
});

it("keeps a Slack installation when its welcome fails and retries the DM on reinstall", async () => {
  const owner = await signIn("WelcomeRetry");
  const post = vi.fn(() => HttpResponse.json({ ok: true }));
  post.mockImplementationOnce(() => HttpResponse.json({ ok: false, error: "channel_not_found" }));
  mockSlackInstall("TRETRY", post);
  const install = await startInstall(owner);
  const response = await installCallback(install.cookie, install.state);
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe("/app?installed=1&app=ACARL&team=TRETRY");
  const claim = env.DB.prepare(
    "SELECT welcomed_at FROM slack_installations WHERE team_id = ?",
  ).bind("TRETRY");
  expect(await claim.first()).toEqual({ welcomed_at: null });
  expect(post).toHaveBeenCalledOnce();

  const retry = await startInstall(owner);
  expect((await installCallback(retry.cookie, retry.state)).headers.get("Location")).toBe(
    response.headers.get("Location"),
  );
  expect(await claim.first("welcomed_at")).toEqual(expect.any(Number));
  expect(post).toHaveBeenCalledTimes(2);
});

it("downloads one month of the active organization's usage as CSV", async () => {
  const own = await signIn("CsvOwn");
  const other = await signIn("CsvOther");
  const ledger = new D1LedgerRepository(env.DB);
  const spend = {
    reservationId: reservationId.parse("csv-hold"),
    memberId: memberId.parse("UCSV"),
    taskId: taskId.parse("=csv,task"),
    spendKind: "model",
    priceTableVersion: "test",
  } as const;
  const at = Date.UTC(2026, 11, 31, 23, 59, 59);
  await ledger.append(own.org, {
    kind: "topup",
    amount: microUsd(10_000_000),
    createdAt: Date.UTC(2026, 11, 1),
    idempotencyKey: "csv-topup",
  });
  await ledger.append(own.org, {
    ...spend,
    kind: "reserve",
    amount: microUsd(200_000),
    createdAt: at,
    idempotencyKey: "csv-reserve",
  });
  await ledger.append(own.org, {
    ...spend,
    kind: "settle",
    amount: microUsd(110_000),
    createdAt: at,
    idempotencyKey: "csv-settle",
  });

  const services = webServices(env, Date.now);
  const download = (query: string, cookie?: string) =>
    usageCsv(
      new Request(`${origin}/app/usage.csv${query}`, cookie ? { headers: { Cookie: cookie } } : {}),
      services,
    );
  const header =
    "Date (UTC),Type,Model (USD),Server time (USD),Paid tools (USD),Carl fee (USD),Balance change (USD)\r\n";

  const file = await download(`?month=2026-12&org=${other.org}`, own.cookie);
  expect(file.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
  expect(file.headers.get("Content-Disposition")).toBe(
    'attachment; filename="carl-usage-2026-12.csv"',
  );
  expect(await file.text()).toBe(
    `${header}2026-12-01 00:00:00,Top-up,,,,,10.00\r\n2026-12-31 23:59:59,Task,0.10,0.00,0.00,0.01,-0.11\r\n`,
  );
  expect(await (await download("?month=2027-01", own.cookie)).text()).toBe(header);
  expect(await (await download("?month=2026-12", other.cookie)).text()).toBe(header);

  for (const query of ["", "?month=2026-13", "?month=2026-1"]) {
    expect((await download(query, own.cookie)).status).toBe(400);
  }
  expect((await download("?month=2026-12")).status).toBe(302);
});

it("only returns balance and paginated ledger rows for the active organization", async () => {
  const own = await signIn("LedgerOwn");
  const other = await signIn("LedgerOther");
  const ledger = new D1LedgerRepository(env.DB);
  for (let i = 0; i < 26; i++) {
    await ledger.append(own.org, {
      kind: "topup",
      amount: microUsd(123),
      createdAt: 50,
      idempotencyKey: `fixture-${String(i)}`,
    });
  }
  await ledger.append(other.org, {
    kind: "topup",
    amount: microUsd(999),
    createdAt: 50,
    idempotencyKey: "other",
  });

  const headers = { Cookie: own.cookie };
  const services = webServices(env, Date.now);
  const dashboard = await appPage(
    new Request(`${origin}/app?org=${other.org}`, { headers }),
    services,
  );
  if (dashboard instanceof Response) throw new Error("Expected dashboard data");
  expect(dashboard.active?.balance).toBe(26 * 123);
  const page = await usagePage(
    new Request(`${origin}/app/usage?org=${other.org}`, { headers }),
    services,
  );
  if (page instanceof Response || !page.older) throw new Error("Expected a paginated ledger");
  const older = await usagePage(
    new Request(`${origin}/app/usage${page.older}`, { headers }),
    services,
  );
  if (older instanceof Response) throw new Error("Expected the second ledger page");
  expect(page.items).toHaveLength(25);
  expect(older.items).toHaveLength(1);
  expect(older.older).toBeUndefined();
  expect(new Set([...page.items, ...older.items].map(({ id }) => id)).size).toBe(26);
  expect(page.newer).toBeUndefined();
  if (!older.newer) throw new Error("Expected a link back to newer usage");
  const newer = await usagePage(
    new Request(`${origin}/app/usage${older.newer}`, { headers }),
    services,
  );
  if (newer instanceof Response) throw new Error("Expected the newer ledger page");
  expect(newer.items).toEqual(page.items);
  expect(newer.newer).toBeUndefined();
  const both = await usagePage(
    new Request(`${origin}/app/usage?before=1&after=1&id=x`, { headers }),
    services,
  );
  expect(both instanceof Response && both.status).toBe(400);
  expect(
    [...page.items, ...older.items].every((item) => item.type === "topup" && item.amount === 123),
  ).toBe(true);

  const theirPage = await usagePage(
    new Request(`${origin}/app/usage`, { headers: { Cookie: other.cookie } }),
    services,
  );
  if (theirPage instanceof Response) throw new Error("Expected ledger data");
  expect(theirPage.items.map((item) => (item.type === "task" ? 0 : item.amount))).toEqual([999]);
  await expect(usagePage(new Request(`${origin}/app/usage`), services)).resolves.toMatchObject({
    status: 302,
  });
  const switchAttempt = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { Cookie: own.cookie, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ organizationId: other.org }),
  });
  expect(switchAttempt.status).toBe(403);
  const afterAttempt = await appPage(new Request(`${origin}/app`, { headers }), services);
  if (afterAttempt instanceof Response) throw new Error("Expected dashboard data");
  expect(afterAttempt.active?.balance).not.toBe(999);
});

async function startGitHubSetup(cookie: string, installationId: number) {
  const response = await send(`/github/setup?installation_id=${String(installationId)}`, {
    headers: { Cookie: cookie },
  });
  const authorization = new URL(response.headers.get("Location") ?? "");
  expect(authorization.origin + authorization.pathname).toBe(
    "https://github.com/login/oauth/authorize",
  );
  expect(authorization.searchParams.get("redirect_uri")).toBe(`${origin}/github/callback`);
  expect(response.headers.getSetCookie()[0]).toMatch(
    /^(?=.*Path=\/github)(?=.*HttpOnly)(?=.*Secure)(?=.*SameSite=Lax)(?=.*Max-Age=600)carl_github_install=/,
  );
  const state = authorization.searchParams.get("state");
  if (!state) throw new Error("Expected GitHub install state");
  return { state, cookie: `${cookie}; ${cookiePairs(response)}` };
}

function gitHubCallback(setup: { state: string; cookie: string }) {
  return send(`/github/callback?state=${setup.state}&code=github-code`, {
    headers: { Cookie: setup.cookie },
  });
}

it("links a GitHub installation only after OAuth verifies access and rejects another org's claim", async () => {
  const owner = await signIn("GitHubOwner");
  const other = await signIn("GitHubOther");
  const install = await send("/github/install", { headers: { Cookie: owner.cookie } });
  expect(install.headers.get("Location")).toBe(
    "https://github.com/apps/carl-fixture/installations/new",
  );

  let exchanges = 0;
  const listing: string[] = [];
  network.use(
    http.post("https://github.com/login/oauth/access_token", async ({ request }) => {
      exchanges++;
      expect(request.headers.get("accept")).toBe("application/json");
      expect((await request.formData()).get("code")).toBe("github-code");
      return HttpResponse.json({ access_token: "ghu_fixture" });
    }),
    http.get("https://api.github.com/user/installations", ({ request }) => {
      const page = new URL(request.url).searchParams.get("page") ?? "";
      listing.push(page);
      expect(request.headers.get("authorization")).toBe("token ghu_fixture");
      return page === "1"
        ? HttpResponse.json(
            {
              installations: [
                {
                  id: 44,
                  app_id: 456,
                  account: { id: 2, login: "other-app", type: "Organization" },
                },
              ],
            },
            {
              headers: { Link: '<https://api.github.com/user/installations?page=2>; rel="next"' },
            },
          )
        : HttpResponse.json({
            installations: [
              { id: 45, app_id: 123, account: { id: 3, login: "acme", type: "Organization" } },
              {
                id: 47,
                app_id: 123,
                account: { id: 4, login: "also-accessible", type: "Organization" },
              },
            ],
          });
    }),
    http.get("https://api.github.com/user/memberships/orgs/acme", ({ request }) => {
      expect(request.headers.get("authorization")).toBe("token ghu_fixture");
      return HttpResponse.json({ role: "admin", state: "active" });
    }),
  );

  const setup = await startGitHubSetup(owner.cookie, 45);
  const badState = await gitHubCallback({ ...setup, state: crypto.randomUUID() });
  expect(badState.headers.get("Location")).toBe("/app?error=github-state");
  expect(badState.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect(exchanges).toBe(0);
  for (const id of [44, 46]) {
    const spoofed = await gitHubCallback(await startGitHubSetup(owner.cookie, id));
    expect(spoofed.headers.get("Location")).toBe("/app?error=github-none");
    const row = await env.DB.prepare("SELECT * FROM github_installations WHERE installation_id = ?")
      .bind(id)
      .first();
    expect(row).toBeNull();
  }

  expect((await gitHubCallback(setup)).headers.get("Location")).toBe("/app?github=linked");
  const duplicate = await gitHubCallback(await startGitHubSetup(other.cookie, 45));
  expect(duplicate.headers.get("Location")).toBe("/app?error=github-conflict");
  expect(listing).toEqual(["1", "2", "1", "2", "1", "2", "1", "2"]);
  const page = await appPage(
    new Request(`${origin}/app?github=linked`, { headers: { Cookie: owner.cookie } }),
    webServices(env, Date.now),
  );
  expect(page).toMatchObject({
    github: "linked",
    active: { github: [{ installationId: 45, accountLogin: "acme" }] },
  });
  const row = await env.DB.prepare(
    "SELECT * FROM github_installations WHERE installation_id = 45",
  ).first();
  expect(row).toMatchObject({
    org_id: owner.org,
    account_login: "acme",
    account_type: "Organization",
  });
  expect(JSON.stringify(row)).not.toContain("ghu_fixture");
  const request = new Request(`${origin}/app`, { headers: { Cookie: owner.cookie } });
  const renderDashboard = async () => {
    const loaderData = await overviewPage(request, webServices(env, Date.now));
    if (loaderData instanceof Response) throw new Error("Expected a dashboard");
    const stream = await renderToReadableStream(
      createElement(StaticRouter, {
        location: "/app",
        children: createElement(Dashboard, { loaderData }),
      }),
    );
    return new Response(stream).text();
  };
  expect(await renderDashboard()).toContain("No events received yet");
  await env.DB.prepare(
    "UPDATE github_installations SET last_event_at = ? WHERE installation_id = 45",
  )
    .bind(Date.UTC(2026, 11, 22, 12, 30))
    .run();
  expect(await renderDashboard()).toContain("Last event received Dec 22, 12:30 UTC");
  expect(
    await env.DB.prepare("SELECT * FROM github_installations WHERE installation_id = 47").first(),
  ).toBeNull();
});

it("refuses GitHub setup without an installation ID", async () => {
  const owner = await signIn("GitHubMissingId");
  const response = await send("/github/setup", { headers: { Cookie: owner.cookie } });
  expect(response.headers.get("Location")).toBe("/app?error=github-state");
  expect(response.headers.get("Set-Cookie")).toBeNull();
});

it.each([
  {
    title: "an active organization member",
    status: 200,
    body: { role: "member", state: "active" },
  },
  { title: "a pending organization admin", status: 200, body: { role: "admin", state: "pending" } },
  { title: "an inaccessible membership", status: 403, body: { message: "Forbidden" } },
  { title: "a missing membership", status: 404, body: { message: "Not found" } },
])("refuses linking for $title", async ({ status, body }) => {
  const owner = await signIn("GitHubOrgMember");
  mockGitHubAccount({ id: 3, login: "acme", type: "Organization" });
  network.use(
    http.get("https://api.github.com/user/memberships/orgs/acme", () =>
      HttpResponse.json(body, { status }),
    ),
  );
  const response = await gitHubCallback(await startGitHubSetup(owner.cookie, 48));
  expect(response.headers.get("Location")).toBe("/app?error=github-not-admin");
  expect(
    await env.DB.prepare("SELECT * FROM github_installations WHERE installation_id = 48").first(),
  ).toBeNull();
});

it.each([false, true])(
  "links a personal installation only if the user owns it (owned: %s)",
  async (owned) => {
    const owner = await signIn("GitHubPersonal");
    mockGitHubAccount({ id: 3, login: "octocat", type: "User" });
    network.use(
      http.get("https://api.github.com/user", ({ request }) => {
        expect(request.headers.get("authorization")).toBe("token ghu_fixture");
        return HttpResponse.json({ id: owned ? 3 : 4 });
      }),
    );
    const response = await gitHubCallback(await startGitHubSetup(owner.cookie, 48));
    expect(response.headers.get("Location")).toBe(
      owned ? "/app?github=linked" : "/app?error=github-none",
    );
    const linked = await env.DB.prepare(
      "SELECT * FROM github_installations WHERE installation_id = 48",
    ).first();
    expect(linked?.org_id ?? null).toBe(owned ? owner.org : null);
  },
);

function mockGitHubAccount(account: { id: number; login: string; type: "User" | "Organization" }) {
  network.use(
    http.post("https://github.com/login/oauth/access_token", () =>
      HttpResponse.json({ access_token: "ghu_fixture" }),
    ),
    http.get("https://api.github.com/user/installations", () =>
      HttpResponse.json({ installations: [{ id: 48, app_id: 123, account }] }),
    ),
  );
}

it("records public channel learning only after installer consent and Slack grants the scopes", async () => {
  const owner = await signIn("KnowledgeConsent");
  const post = vi.fn(() => HttpResponse.json({ ok: true }));
  mockSlackInstall("TCONSENT", post, true);
  const install = await startInstall(owner, true);
  const result = await installCallback(install.cookie, install.state);
  expect(result.headers.get("Location")).toContain("installed=1");
  expect(
    await env.DB.prepare("SELECT knowledge_consented_at FROM slack_installations WHERE team_id = ?")
      .bind("TCONSENT")
      .first("knowledge_consented_at"),
  ).toEqual(expect.any(Number));
  expect(post).toHaveBeenCalledOnce();
});

function saveAutoTopUp(
  cookie: string,
  fields: Record<string, string>,
  country = "US",
  context?: ExecutionContext,
) {
  return send(
    "/billing/auto-top-up",
    {
      method: "POST",
      headers: { Origin: origin, Cookie: cookie, "cf-ipcountry": country },
      body: new URLSearchParams(fields),
    },
    context,
  );
}

async function saveCard(org: string, country = "US") {
  await env.DB.batch([
    env.DB.prepare("UPDATE orgs SET stripe_customer_id = ? WHERE id = ?").bind(`cus_${org}`, org),
    env.DB.prepare(
      "INSERT INTO saved_cards (org_id, payment_method_id, brand, last4, billing_country, saved_at) VALUES (?, ?, 'visa', '4242', ?, 0) ON CONFLICT (org_id) DO UPDATE SET billing_country = excluded.billing_country",
    ).bind(org, `pm_${org}`, country),
  ]);
}

const autoTopUpOn = { enabled: "on", threshold: "5", amount: "25", monthlyCap: "100" };

it("lets owners turn on auto top-up with a saved card outside the UAE, then tops up at once", async () => {
  const { cookie, org } = await signIn("AutoOwner");
  const location = async (response: Response | Promise<Response>) =>
    (await response).headers.get("Location");
  expect(await location(saveAutoTopUp("", autoTopUpOn))).toBe("/");
  expect(await location(saveAutoTopUp(cookie, autoTopUpOn))).toBe(
    "/app/billing?error=auto-top-up-card#auto-top-up",
  );
  await saveCard(org);
  expect(await location(saveAutoTopUp(cookie, autoTopUpOn, "AE"))).toBe(
    "/app/billing?error=region#auto-top-up",
  );
  expect(await location(saveAutoTopUp(cookie, { ...autoTopUpOn, amount: "3" }))).toBe(
    "/app/billing?error=auto-top-up-invalid#auto-top-up",
  );
  const foreign = send("/billing/auto-top-up", {
    method: "POST",
    headers: { Origin: "https://other.example.test", Cookie: cookie },
    body: new URLSearchParams(autoTopUpOn),
  });
  expect((await foreign).status).toBe(403);

  const intents: Record<string, unknown>[] = [];
  const keys: (string | null)[] = [];
  network.use(
    http.get(`https://api.stripe.com/v1/customers/cus_${org}`, () =>
      HttpResponse.json({ id: `cus_${org}`, object: "customer", address: { country: "US" } }),
    ),
    http.post("https://api.stripe.com/v1/payment_intents", async ({ request }) => {
      intents.push(Object.fromEntries(await request.formData()));
      keys.push(request.headers.get("Idempotency-Key"));
      return HttpResponse.json({
        id: "pi_auto_web",
        object: "payment_intent",
        status: "succeeded",
      });
    }),
  );
  const context = createExecutionContext();
  expect(await location(saveAutoTopUp(cookie, autoTopUpOn, "US", context))).toBe(
    "/app/billing?autotopup=saved#auto-top-up",
  );
  await waitOnExecutionContext(context);
  expect(intents).toEqual([
    expect.objectContaining({
      amount: "2500",
      currency: "usd",
      customer: `cus_${org}`,
      payment_method: `pm_${org}`,
      off_session: "true",
      confirm: "true",
      "metadata[product]": "carl",
      "metadata[purpose]": "auto_top_up",
      "metadata[org_id]": org,
    }),
  ]);
  expect(keys[0]).toMatch(/^carl-auto-top-up:/);

  const ledger = new D1LedgerRepository(env.DB);
  expect(await ledger.balance(org)).toBe(0);
  const charge = await env.DB.prepare("SELECT id FROM auto_top_up_charges WHERE org_id = ?")
    .bind(org)
    .first<{ id: string }>();
  const payload = {
    id: "evt_auto_web",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_auto_web",
        object: "payment_intent",
        amount_received: 2_500,
        currency: "usd",
        status: "succeeded",
        metadata: { product: "carl", purpose: "auto_top_up", org_id: org, charge_id: charge?.id },
      },
    },
  };
  for (let i = 0; i < 2; i++) {
    const delivery = await signStripeWebhook(`${origin}${webhookPath}`, payload, "whsec_fixture");
    expect((await app.fetch(delivery, env)).status).toBe(200);
  }
  expect(await ledger.balance(org)).toBe(25_000_000);

  const page = await appPage(
    new Request(`${origin}/app`, { headers: { Cookie: cookie } }),
    webServices(env, Date.now),
  );
  if (page instanceof Response) throw new Error("Expected dashboard data");
  expect(page.active?.autoTopUp).toMatchObject({
    enabled: true,
    amount: 25_000_000,
    chargedThisMonth: 25_000_000,
    card: { brand: "visa", last4: "4242" },
  });

  const removeCard = () =>
    send("/billing/card/remove", {
      method: "POST",
      headers: { Origin: origin, Cookie: cookie },
      body: new URLSearchParams(),
    });
  const detached: string[] = [];
  network.use(
    http.post("https://api.stripe.com/v1/payment_methods/:id/detach", ({ params }) => {
      detached.push(String(params.id));
      return HttpResponse.json({ id: params.id, object: "payment_method" });
    }),
  );
  expect(await location(removeCard())).toBe("/app/billing?autotopup=card-removed#auto-top-up");
  expect(await location(removeCard())).toBe("/app/billing?autotopup=card-removed#auto-top-up");
  expect(detached).toEqual([`pm_${org}`]);
  expect(
    await env.DB.prepare(
      "SELECT a.enabled, c.org_id AS card FROM auto_top_ups a LEFT JOIN saved_cards c ON c.org_id = a.org_id WHERE a.org_id = ?",
    )
      .bind(org)
      .first(),
  ).toEqual({ enabled: 0, card: null });

  await env.DB.prepare("UPDATE member SET role = 'member' WHERE organization_id = ?")
    .bind(org)
    .run();
  expect(await location(saveAutoTopUp(cookie, { ...autoTopUpOn, enabled: "" }))).toBe(
    "/app/billing?error=not-allowed#auto-top-up",
  );
  expect(await location(removeCard())).toBe("/app/billing?error=not-allowed#auto-top-up");
});

it("tells the installer in Slack when the cron's auto top-up is declined", async () => {
  const owner = await signIn("AutoDeclined");
  mockSlackInstall(
    "TAUTO",
    vi.fn(() => HttpResponse.json({ ok: true })),
  );
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  await saveCard(owner.org);
  const saved = await webServices(env, Date.now).autoTopUps.save(
    orgId.parse(owner.org),
    autoTopUpOn,
    { by: "user", ipCountry: "US" },
    Date.now(),
  );
  expect(saved.kind).toBe("saved");

  const notices: string[] = [];
  network.use(
    http.get(`https://api.stripe.com/v1/customers/cus_${owner.org}`, () =>
      HttpResponse.json({ id: `cus_${owner.org}`, object: "customer", address: null }),
    ),
    http.post("https://api.stripe.com/v1/payment_intents", () =>
      HttpResponse.json(
        {
          error: {
            type: "card_error",
            code: "card_declined",
            decline_code: "insufficient_funds",
            message: "Your card has insufficient funds.",
          },
        },
        { status: 402 },
      ),
    ),
    http.post("https://slack.com/api/chat.postMessage", async ({ request }) => {
      const text = (await request.formData()).get("text");
      if (typeof text === "string") notices.push(text);
      return HttpResponse.json({ ok: true });
    }),
  );
  const context = createExecutionContext();
  app.scheduled({} as ScheduledController, env, context);
  await waitOnExecutionContext(context);
  expect(notices).toEqual([
    `Carl could not add credits automatically: your saved card was declined. Auto top-up is now off, and Carl stops when the balance runs out. <${origin}/app/billing#auto-top-up|Add credits and turn auto top-up back on>.`,
  ]);
  const settings = await env.DB.prepare(
    "SELECT enabled, stopped_reason FROM auto_top_ups WHERE org_id = ?",
  )
    .bind(owner.org)
    .first();
  expect(settings).toEqual({ enabled: 0, stopped_reason: "declined" });

  // A credited top-up is announced too.
  await env.DB.prepare(
    "INSERT INTO auto_top_up_charges (id, org_id, amount_micro_usd, month, status, payment_method_id, created_at, updated_at) VALUES ('web-credited', ?, 25000000, '2026-12', 'pending', 'pm', 0, 0)",
  )
    .bind(owner.org)
    .run();
  const payload = {
    id: "evt_auto_credited",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_auto_credited",
        object: "payment_intent",
        amount_received: 2_500,
        currency: "usd",
        status: "succeeded",
        metadata: {
          product: "carl",
          purpose: "auto_top_up",
          org_id: owner.org,
          charge_id: "web-credited",
        },
      },
    },
  };
  const delivery = await signStripeWebhook(`${origin}${webhookPath}`, payload, "whsec_fixture");
  expect((await app.fetch(delivery, env)).status).toBe(200);
  expect(notices.at(-1)).toBe(
    `Carl added $25 to your credits. <${origin}/app/billing#auto-top-up|See auto top-up>.`,
  );
});

function checkoutWith(cookie: string, headers: Record<string, string>) {
  return send("/billing/checkout", {
    method: "POST",
    headers: { Origin: origin, Cookie: cookie, ...headers },
    body: new URLSearchParams({ pack: "10000000", billingCountry: "US" }),
  });
}

it("reads the visitor country from the edge only when it proves itself, and allows unknown", async () => {
  const { cookie, org } = await signIn("EdgeCountry");
  const sessionsCreated: string[] = [];
  network.use(
    http.post("https://api.stripe.com/v1/customers", () => HttpResponse.json({ id: "cus_edge" })),
    http.get("https://api.stripe.com/v1/customers/cus_edge", () =>
      HttpResponse.json({ id: "cus_edge", object: "customer", address: null }),
    ),
    http.post("https://api.stripe.com/v1/checkout/sessions", () => {
      sessionsCreated.push("created");
      return HttpResponse.json({
        id: `cs_edge_${crypto.randomUUID()}`,
        url: "https://checkout.stripe.com/c/pay/cs_edge",
      });
    }),
  );
  const secret = "edge-secret-fixture";
  const location = async (headers: Record<string, string>) =>
    (await checkoutWith(cookie, headers)).headers.get("Location");

  // The edge says AE while Cloudflare's own header says GB: the edge wins and the UAE is refused.
  expect(
    await location({ "x-visitor-country": "AE", "x-edge-secret": secret, "cf-ipcountry": "GB" }),
  ).toBe("/app/billing?error=region#credits");
  expect(await location({ "x-visitor-country": "GB", "x-edge-secret": secret })).toBe(
    "https://checkout.stripe.com/c/pay/cs_edge",
  );
  // A forged header without the secret is ignored in both directions.
  expect(await location({ "x-visitor-country": "GB", "cf-ipcountry": "AE" })).toBe(
    "/app/billing?error=region#credits",
  );
  expect(
    await location({
      "x-visitor-country": "AE",
      "x-edge-secret": "wrong",
      "cf-ipcountry": "GB",
    }),
  ).toBe("https://checkout.stripe.com/c/pay/cs_edge");
  // Unknown (missing, XX, Tor) is not refused: a session is created and the country recorded as null.
  sessionsCreated.length = 0;
  const stripeUrl = "https://checkout.stripe.com/c/pay/cs_edge";
  for (const unknown of [{}, { "cf-ipcountry": "XX" }, { "cf-ipcountry": "T1" }]) {
    expect(await location(unknown)).toBe(stripeUrl);
  }
  expect(await location({ "x-visitor-country": "XX", "x-edge-secret": secret })).toBe(stripeUrl);
  expect(sessionsCreated).toHaveLength(4);
  const rows = await env.DB.prepare(
    "SELECT outcome, COUNT(*) AS n FROM checkout_attempts WHERE org_id = ? AND ip_country IS NULL GROUP BY outcome",
  )
    .bind(org)
    .all();
  expect(rows.results).toEqual([{ outcome: "created", n: 4 }]);
});

it("does not create a Stripe customer for a blocked country", async () => {
  const { cookie } = await signIn("NoCustomer");
  const customers: string[] = [];
  network.use(
    http.post("https://api.stripe.com/v1/customers", () => {
      customers.push("created");
      return HttpResponse.json({ id: "cus_none" });
    }),
  );
  expect((await startCheckout(cookie, "10000000", origin, "AE")).headers.get("Location")).toBe(
    "/app/billing?error=region#credits",
  );
  expect(customers).toEqual([]);
  expect(
    (await startCheckout(cookie, "10000000", origin, "GB", "AE")).headers.get("Location"),
  ).toBe("/app/billing?error=region#credits");
  expect((await startCheckout(cookie, "10000000", origin, "GB", "")).status).toBe(400);
  expect(customers).toHaveLength(0);
});

it("refuses turning on auto top-up from a UAE country but not an unknown one", async () => {
  const { cookie, org } = await signIn("AutoUnknown");
  await saveCard(org);
  expect((await saveAutoTopUp(cookie, autoTopUpOn, "AE")).headers.get("Location")).toBe(
    "/app/billing?error=region#auto-top-up",
  );
  expect((await saveAutoTopUp(cookie, autoTopUpOn, "XX")).headers.get("Location")).toBe(
    "/app/billing?autotopup=saved#auto-top-up",
  );
});

it("keeps the saved card when Stripe cannot detach it, so removal can be retried", async () => {
  const { cookie, org } = await signIn("DetachFirst");
  await saveCard(org);
  let failing = true;
  network.use(
    http.post("https://api.stripe.com/v1/payment_methods/:id/detach", ({ params }) =>
      failing
        ? HttpResponse.json(
            { error: { type: "authentication_error", message: "Invalid API Key" } },
            { status: 401 },
          )
        : HttpResponse.json({ id: params.id, object: "payment_method" }),
    ),
  );
  const remove = () =>
    send("/billing/card/remove", {
      method: "POST",
      headers: { Origin: origin, Cookie: cookie },
      body: new URLSearchParams(),
    });
  const cards = () =>
    env.DB.prepare("SELECT COUNT(*) AS n FROM saved_cards WHERE org_id = ?").bind(org).first();
  expect((await remove()).status).toBe(500);
  expect(await cards()).toEqual({ n: 1 });
  failing = false;
  expect((await remove()).headers.get("Location")).toBe(
    "/app/billing?autotopup=card-removed#auto-top-up",
  );
  expect(await cards()).toEqual({ n: 0 });
});

function postForm(
  path: string,
  cookie: string,
  country = "US",
  requestOrigin = origin,
  billingCountry = "US",
) {
  return send(path, {
    method: "POST",
    headers: {
      Origin: requestOrigin,
      Cookie: cookie,
      "Content-Type": "application/x-www-form-urlencoded",
      "cf-ipcountry": country,
    },
    body: new URLSearchParams({ billingCountry }),
  });
}

async function deliverEvent(payload: object) {
  const delivery = await signStripeWebhook(`${origin}${webhookPath}`, payload, "whsec_fixture");
  expect((await app.fetch(delivery, env)).status).toBe(200);
}

it("sells the plan through subscription Checkout, grants on the paid invoice and shows it", async () => {
  const { cookie, org } = await signIn("Plan");
  let address: { country: string } | null = null;
  const prices: (string | null)[] = [];
  network.use(
    http.post("https://api.stripe.com/v1/customers", () =>
      HttpResponse.json({ id: "cus_plan_web" }),
    ),
    http.get("https://api.stripe.com/v1/customers/cus_plan_web", () =>
      HttpResponse.json({ id: "cus_plan_web", object: "customer", address }),
    ),
    http.post("https://api.stripe.com/v1/checkout/sessions", async ({ request }) => {
      const fields = await request.formData();
      expect(fields.get("mode")).toBe("subscription");
      expect(fields.get("subscription_data[metadata][product]")).toBe("carl");
      expect(fields.get("success_url")).toBe(`${origin}/app/billing?plan=success#plan`);
      prices.push(fields.get("line_items[0][price]") as string | null);
      return HttpResponse.json({
        id: "cs_plan_web",
        url: "https://checkout.stripe.com/c/pay/cs_plan_web",
      });
    }),
    http.get("https://api.stripe.com/v1/subscriptions", () =>
      HttpResponse.json({ object: "list", data: [] }),
    ),
    http.get("https://api.stripe.com/v1/invoice_payments", () =>
      HttpResponse.json({ object: "list", data: [] }),
    ),
    http.get("https://api.stripe.com/v1/subscriptions/sub_web", () =>
      HttpResponse.json(stripeSubscription({ id: "sub_web", customerId: "cus_plan_web" })),
    ),
    http.post("https://api.stripe.com/v1/billing_portal/sessions", async ({ request }) => {
      const fields = await request.formData();
      expect(fields.get("customer")).toBe("cus_plan_web");
      expect(fields.get("return_url")).toBe(`${origin}/app/billing#plan`);
      // Only the configuration that allows cancelling at period end is used.
      expect(fields.get("configuration")).toBe("bpc_fixture_cancel_only");
      return HttpResponse.json({ url: "https://billing.stripe.com/p/session/web" });
    }),
  );

  expect((await postForm("/billing/plan/checkout", cookie, "US", "https://evil.test")).status).toBe(
    403,
  );
  expect((await postForm("/billing/plan/checkout", cookie, "AE")).headers.get("Location")).toBe(
    "/app/billing?error=region#plan",
  );
  expect(
    (await postForm("/billing/plan/checkout", cookie, "GB", origin, "AE")).headers.get("Location"),
  ).toBe("/app/billing?error=region#plan");
  expect((await postForm("/billing/plan/checkout", cookie, "GB", origin, "")).status).toBe(400);
  address = { country: "AE" };
  expect((await postForm("/billing/plan/checkout", cookie, "GB")).headers.get("Location")).toBe(
    "/app/billing?error=region#plan",
  );
  address = null;
  const started = await postForm("/billing/plan/checkout", cookie);
  expect(started.status).toBe(303);
  expect(started.headers.get("Location")).toBe("https://checkout.stripe.com/c/pay/cs_plan_web");
  expect(prices).toEqual(["price_fixture_plan"]);

  const services = webServices(env, Date.now);
  const before = await appPage(
    new Request(`${origin}/app`, { headers: { Cookie: cookie } }),
    services,
  );
  if (before instanceof Response) throw new Error("Expected dashboard data");
  expect(before.active?.plan.state).toBe("none");
  expect(before.active?.planAvailable).toBe(true);

  const invoice = stripeInvoiceEvent({
    eventId: "evt_plan_inv",
    invoiceId: "in_web",
    customerId: "cus_plan_web",
    subscriptionId: "sub_web",
  });
  await deliverEvent(invoice);
  await deliverEvent(invoice);
  await deliverEvent(
    stripeSubscriptionEvent(
      "customer.subscription.updated",
      stripeSubscription({ id: "sub_web", customerId: "cus_plan_web", cancelAtPeriodEnd: true }),
      { eventId: "evt_plan_sub" },
    ),
  );
  await deliverEvent(
    stripePlanCheckoutEvent({
      eventId: "evt_plan_cs",
      sessionId: "cs_plan_web",
      customerId: "cus_plan_web",
      subscriptionId: "sub_web",
      invoiceId: "in_web",
      country: "NL",
    }),
  );

  const page = await appPage(
    new Request(`${origin}/app`, { headers: { Cookie: cookie } }),
    services,
  );
  if (page instanceof Response) throw new Error("Expected dashboard data");
  expect(page.active?.credits).toEqual({ included: 39_000_000, purchased: 0, total: 39_000_000 });
  expect(page.active?.plan).toMatchObject({ state: "active", cancelsAtPeriodEnd: true });
  expect(await new D1LedgerRepository(env.DB).balance(org)).toBe(39_000_000);

  expect((await postForm("/billing/plan/checkout", cookie)).headers.get("Location")).toBe(
    "/app/billing?error=plan-active#plan",
  );
  const portal = await postForm("/billing/plan/portal", cookie);
  expect(portal.headers.get("Location")).toBe("https://billing.stripe.com/p/session/web");
});

it("keeps the plan routes owner-only and off when no price is configured", async () => {
  const { cookie } = await signIn("PlanOff");
  // No plan yet: the portal sends the visitor back without creating a Stripe customer.
  expect((await postForm("/billing/plan/portal", cookie)).headers.get("Location")).toBe(
    "/app/billing#plan",
  );
  const anonymous = await postForm("/billing/plan/checkout", "");
  expect(anonymous.headers.get("Location")).toBe("/");
  const off = { ...env, STRIPE_PLAN_PRICE_ID: "" };
  const response = await app.fetch(
    new Request(`${origin}/billing/plan/checkout`, {
      method: "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "",
    }),
    off,
  );
  expect(response.headers.get("Location")).toBe("/app/billing?error=plan-unavailable#plan");
});

it("shows a failed sign-in's reference code on the Connections page", async () => {
  const owner = await signIn("WebReference");
  mockSlackInstall(
    "TREFERENCE",
    vi.fn(() => HttpResponse.json({ ok: true })),
  );
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const list = vi.fn<ConnectionsBinding["list"]>().mockResolvedValue({
    role: "admin",
    connections: [
      {
        id: "c_aaaaaaaa",
        name: "Apollo",
        preset: "apollo-io",
        host: "mcp.apollo.io",
        status: "needs_auth",
        private: true,
      },
    ],
    notSetUp: [],
    ownAppRedirectUrl: "https://carl.example.test/mcp/callback",
  });
  const services = () =>
    webServices({ ...env, CARL_AGENT: { ...dashboardBinding(), list } }, Date.now);
  const page = (query: string) =>
    connectionsPage(
      new Request(`${origin}/app/connections${query}`, { headers: { Cookie: owner.cookie } }),
      services(),
    );
  const failed = await page(
    "?team=TREFERENCE&failed=c_aaaaaaaa&reference=authorization%3Ainvalid_client",
  );
  if (failed instanceof Response) throw new Error("Expected connections data");
  expect(failed).toMatchObject({ failed: "Apollo", reference: "authorization:invalid_client" });
  // Anything that isn't a short code is dropped.
  const junk = await page("?team=TREFERENCE&failed=c_aaaaaaaa&reference=%3Cb%3Ehi");
  if (junk instanceof Response) throw new Error("Expected connections data");
  expect(junk).toMatchObject({ failed: "Apollo", reference: undefined });
});

it("renders Ask and shows Off for a tool with an inactive grant", async () => {
  const loaderData = {
    team: workspaceId.parse("TTOOLS"),
    role: "admin",
    preset: "linear",
    notice: undefined,
    connection: {
      id: "c_aaaaaaaa",
      name: "Linear",
      host: "mcp.linear.app",
      status: "active",
      private: false,
      tools: [{ name: "save_issue", policy: "off", alwaysAllowed: true }],
    },
  } satisfies Parameters<typeof ConnectionDetail>[0]["loaderData"];
  const handler = createStaticHandler([
    {
      path: "/app/connections/c_aaaaaaaa",
      element: createElement(ConnectionDetail, { loaderData }),
    },
  ]);
  const context = await handler.query(new Request(`${origin}/app/connections/c_aaaaaaaa`));
  if (context instanceof Response) throw new Error("Expected a connection page");
  const router = createStaticRouter(handler.dataRoutes, context);
  const stream = await renderToReadableStream(
    createElement(StaticRouterProvider, { router, context }),
  );
  const html = await new Response(stream).text();
  expect(html).toMatch(/<button[^>]*value="ask"[^>]*>Ask/);
  expect(html).toContain(">Off</span>");
  expect(html).not.toContain(">Always allow</span>");
});

it("returns to the Connections list after a connection's page disconnects it", async () => {
  const owner = await signIn("WebDisconnect");
  mockSlackInstall(
    "TDISCONNECT",
    vi.fn(() => HttpResponse.json({ ok: true })),
  );
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const apollo = {
    id: "c_aaaaaaaa",
    name: "Apollo",
    preset: "apollo-io",
    host: "mcp.apollo.io",
    status: "active",
    private: true,
    tools: [],
  } as const;
  const run = vi
    .fn<ConnectionsBinding["run"]>()
    .mockResolvedValue({ kind: "message", text: "Disconnected Apollo." });
  const detail = vi
    .fn<ConnectionsBinding["detail"]>()
    .mockResolvedValueOnce({ role: "admin" })
    .mockResolvedValueOnce({ role: "admin", connection: apollo });
  const list = vi
    .fn<ConnectionsBinding["list"]>()
    .mockResolvedValue({ role: "admin", connections: [], notSetUp: [] });
  const services = () =>
    webServices({ ...env, CARL_AGENT: { ...dashboardBinding(), run, detail, list } }, Date.now);
  const disconnect = () =>
    connectionsAction(
      new Request(`${origin}/app/connections/c_aaaaaaaa`, {
        method: "POST",
        headers: { Cookie: owner.cookie, Origin: origin },
        body: new URLSearchParams({
          intent: "disconnect",
          team: "TDISCONNECT",
          id: "c_aaaaaaaa",
          confirm: "yes",
        }),
      }),
      services(),
    );
  const gone = await disconnect();
  if (!(gone instanceof Response)) throw new Error("Expected a redirect");
  expect(gone.status).toBe(303);
  expect(gone.headers.get("Location")).toBe("/app/connections?team=TDISCONNECT&disconnected=1");
  expect(detail).toHaveBeenLastCalledWith(expect.objectContaining({ id: "c_aaaaaaaa" }));
  const shown = await connectionsPage(
    new Request(`${origin}/app/connections?team=TDISCONNECT&disconnected=1`, {
      headers: { Cookie: owner.cookie },
    }),
    services(),
  );
  if (shown instanceof Response) throw new Error("Expected connections data");
  expect(shown.disconnected).toBe(true);
  // A connection that is still there keeps its page and shows why.
  run.mockResolvedValueOnce({ kind: "message", text: "Only the connection owner can do that." });
  await expect(disconnect()).resolves.toEqual({
    notice: "Only the connection owner can do that.",
  });
  run.mockResolvedValueOnce({ kind: "message", text: "get_contact now asks before running." });
  await expect(
    connectionsAction(
      new Request(`${origin}/app/connections/c_aaaaaaaa`, {
        method: "POST",
        headers: { Cookie: owner.cookie, Origin: origin },
        body: new URLSearchParams({
          intent: "ask",
          team: "TDISCONNECT",
          id: "c_aaaaaaaa",
          tool: "get_contact",
        }),
      }),
      services(),
    ),
  ).resolves.toEqual({ notice: "get_contact now asks before running." });
  expect(run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: { kind: "ask", id: "c_aaaaaaaa", tool: "get_contact" },
    }),
  );
});

it("lists and starts connections for the signed-in Slack member through the agent", async () => {
  const owner = await signIn("WebConnect");
  const stranger = await signIn("WebStranger");
  mockSlackInstall(
    "TCONNECT",
    vi.fn(() => HttpResponse.json({ ok: true })),
  );
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const list = vi.fn<ConnectionsBinding["list"]>().mockResolvedValue({
    role: "admin",
    connections: [
      {
        id: "c_aaaaaaaa",
        name: "Linear",
        preset: "linear",
        host: "mcp.linear.app",
        status: "active",
        private: false,
      },
    ],
    notSetUp: ["gmail"],
    ownAppRedirectUrl: "https://carl.example.test/mcp/callback",
  });
  const run = vi
    .fn<ConnectionsBinding["run"]>()
    .mockResolvedValueOnce({ kind: "redirect", url: "https://carl.example.test/mcp/connect/t" })
    .mockResolvedValueOnce({
      kind: "message",
      text: "Only a Slack workspace admin can use `connect`.",
    })
    .mockResolvedValueOnce({ kind: "redirect", url: "https://carl.example.test/mcp/connect/app" });
  const services = () =>
    webServices({ ...env, CARL_AGENT: { ...dashboardBinding(), list, run } }, Date.now);
  const page = (cookie: string, query = "") =>
    connectionsPage(
      new Request(`${origin}/app/connections${query}`, { headers: { Cookie: cookie } }),
      services(),
    );

  const shown = await page(owner.cookie, "?team=TCONNECT&connected=c_aaaaaaaa");
  if (shown instanceof Response) throw new Error("Expected connections data");
  expect(shown).toMatchObject({
    team: "TCONNECT",
    role: "admin",
    connected: "Linear",
    notSetUp: ["gmail"],
    ownAppRedirectUrl: "https://carl.example.test/mcp/callback",
  });
  expect(shown.presets.map(({ preset }) => preset)).toContain("linear");
  // Personal data presets connect privately only, so the page offers no "Only me" choice.
  expect(shown.presets.find(({ preset }) => preset === "gmail")?.private).toBe(true);
  expect(shown.presets.find(({ preset }) => preset === "linear")?.private).toBe(false);
  // An admin connects any preset this deployment has set up.
  const connectable = (data: typeof shown) =>
    data.presets.filter((preset) => preset.connectable).map(({ preset }) => preset);
  expect(connectable(shown)).toContain("linear");
  expect(connectable(shown)).toContain("google-calendar");
  expect(connectable(shown)).not.toContain("gmail");
  // A member connects only personal presets, for themselves.
  list.mockResolvedValueOnce({ role: "member", connections: [], notSetUp: ["gmail"] });
  const asMember = await page(owner.cookie, "?team=TCONNECT");
  if (asMember instanceof Response) throw new Error("Expected connections data");
  expect(connectable(asMember)).toEqual(
    asMember.presets
      .filter((preset) => preset.private && preset.preset !== "gmail")
      .map(({ preset }) => preset),
  );
  expect(connectable(asMember)).toContain("google-drive");
  expect(asMember.ownAppRedirectUrl).toBeUndefined();
  expect(list).toHaveBeenCalledWith({
    workspaceId: "TCONNECT",
    memberId: "UWebConnect",
    orgId: owner.org,
  });
  // Another organization never reaches the agent with this workspace.
  const elsewhere = await page(stranger.cookie, "?team=TCONNECT");
  if (elsewhere instanceof Response) throw new Error("Expected connections data");
  expect(elsewhere).toMatchObject({ team: undefined, role: "ineligible", connections: [] });
  expect(list).toHaveBeenCalledTimes(2);

  const submit = (body: Record<string, string>, requestOrigin = origin) =>
    connectionsAction(
      new Request(`${origin}/app/connections`, {
        method: "POST",
        headers: { Cookie: owner.cookie, Origin: requestOrigin },
        body: new URLSearchParams(body),
      }),
      services(),
    );
  const connect = { intent: "connect", team: "TCONNECT", target: "linear", private: "on" };
  expect((await submit(connect, "https://evil.example")) as Response).toMatchObject({
    status: 403,
  });
  const redirected = await submit(connect);
  if (!(redirected instanceof Response)) throw new Error("Expected a redirect");
  expect(redirected.status).toBe(303);
  expect(redirected.headers.get("Location")).toBe("https://carl.example.test/mcp/connect/t");
  expect(run).toHaveBeenLastCalledWith({
    workspaceId: "TCONNECT",
    memberId: "UWebConnect",
    orgId: owner.org,
    action: { kind: "connect", target: "linear", private: true },
  });
  await expect(submit({ ...connect, private: "" })).resolves.toEqual({
    notice: "Check the connection details and try again.",
  });
  await expect(
    submit({ intent: "disconnect", team: "TCONNECT", id: "c_aaaaaaaa", confirm: "yes" }),
  ).resolves.toEqual({
    notice: "Only a Slack workspace admin can use connect.",
  });
  await expect(submit({ ...connect, target: "http://plain.example/mcp" })).resolves.toMatchObject({
    notice: "Check the connection details and try again.",
  });
  expect(run).toHaveBeenCalledTimes(2);
  const app = {
    clientId: "customer-app",
    clientSecret: "customer-secret",
    scopes: "reports.read",
  };
  const target = "https://custom.example/mcp";
  const ownAppForm = { intent: "connect-own-app", team: "TCONNECT", target, ...app };
  await expect(submit(ownAppForm, "https://evil.example")).resolves.toMatchObject({ status: 403 });
  const signin = await submit(ownAppForm);
  if (!(signin instanceof Response)) throw new Error("Expected an OAuth setup link");
  expect(signin.headers.get("Location")).toBe("https://carl.example.test/mcp/connect/app");
  expect(run).toHaveBeenLastCalledWith({
    workspaceId: "TCONNECT",
    memberId: "UWebConnect",
    orgId: owner.org,
    action: { kind: "connect-own-app", target, private: false, app },
  });

  const api = { intent: "connect-api", team: "TCONNECT", target: "https://api.example/v1" };
  await submit({ ...api, name: "billing", private: "on" });
  expect(run).toHaveBeenLastCalledWith({
    workspaceId: "TCONNECT",
    memberId: "UWebConnect",
    orgId: owner.org,
    action: { kind: "connect-api", target: api.target, name: "billing", private: true },
  });
  await submit({ ...api, name: "" });
  expect(run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: { kind: "connect-api", target: api.target, private: false },
    }),
  );
  const refusedRuns = run.mock.calls.length;
  await expect(
    submit({ ...api, name: "", target: "http://api.example/v1" }),
  ).resolves.toMatchObject({ notice: "Check the connection details and try again." });
  expect(run).toHaveBeenCalledTimes(refusedRuns);
});

it("creates and uploads skills from the dashboard, and refuses files that aren't a skill", async () => {
  const owner = await signIn("WebSkills");
  mockSlackInstall("TSKILLS", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  expect((await installCallback(install.cookie, install.state)).status).toBe(302);
  const binding = dashboardBinding();
  const change = vi
    .spyOn(binding, "changeSkill")
    .mockResolvedValue({ notice: "Saved `a &lt; b`." });
  const services = webServices({ ...env, CARL_AGENT: binding }, Date.now);
  const submit = (fields: Record<string, string>, files: File[] = [], from = origin) => {
    const body = new FormData();
    for (const [name, value] of Object.entries({ team: "TSKILLS", ...fields }))
      body.set(name, value);
    for (const file of files) body.append("files", file);
    const headers = { Cookie: owner.cookie, Origin: from };
    const url = `${origin}/app/skills`;
    return skillsAction(new Request(url, { method: "POST", headers, body }), services);
  };
  const saved = () => change.mock.lastCall?.[0].change;
  const written = { scope: "personal", name: "my-notes", description: "Notes" };

  await expect(
    submit({ kind: "create", ...written }, [], "https://evil.example"),
  ).resolves.toMatchObject({
    status: 403,
  });
  expect(change).not.toHaveBeenCalled();
  await expect(submit({ kind: "create", ...written, instructions: "One\r\nTwo" })).resolves.toEqual(
    { notice: "Saved a < b." },
  );
  expect(saved()).toEqual({
    kind: "save",
    scope: "personal",
    skill: { name: "my-notes", description: "Notes", instructions: "One\nTwo" },
    create: true,
  });

  const main = "---\nname: weekly-report\ndescription: Writes it.\nallowed-tools: all\n---\nSteps.";
  const upload = { kind: "upload", scope: "workspace" };
  await submit({ ...upload, replace: "yes" }, [
    new File(["Plain words."], "report/refs/tone.md"),
    new File([main], "report/SKILL.md"),
  ]);
  const skill = { name: "weekly-report", description: "Writes it.", instructions: "Steps." };
  expect(saved()).toEqual({
    kind: "save",
    scope: "workspace",
    skill: { ...skill, files: { "refs/tone.md": "Plain words." } },
    create: false,
  });
  await submit(upload, [new File([main], "weekly.md")]);
  expect(saved()).toMatchObject({ skill: { ...skill, files: {} }, create: true });

  change.mockClear();
  for (const files of [
    [],
    [new File(["No header"], "SKILL.md")],
    [new File([main], "a.md"), new File([main], "b.md")],
    [new File([main], "a/SKILL.md"), new File([main], "b/SKILL.md")],
    [new File([main], "SKILL.md"), new File([new Uint8Array([0xff, 0xfe, 0])], "logo.png")],
    [new File([main], "SKILL.md"), new File(["x".repeat(32 * 1024 + 1)], "large.md")],
    [
      new File([main], "SKILL.md"),
      ...Array.from({ length: 21 }, (_, i) => new File(["x"], `${String(i)}.md`)),
    ],
  ]) {
    await expect(submit(upload, files)).resolves.toMatchObject({
      notice: expect.any(String) as string,
    });
  }
  await submit({ kind: "delete", scope: "workspace", name: "weekly-report" });
  expect(change).not.toHaveBeenCalled();
});

it("shows a proposal's author to admins and only the caller's own skills to members", async () => {
  const owner = await signIn("WebSkillRead");
  mockSlackInstall("TSKILLREAD", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  expect((await installCallback(install.cookie, install.state)).status).toBe(302);
  const binding = dashboardBinding();
  const author = memberId.parse("UAUTHOR");
  const about = { name: "launch", description: "Launch steps" };
  const proposal = { ...about, id: "abc234", proposedBy: author, outside: true, createdAt: 1 };
  const lists = { workspace: [], personal: [], starters: [about], proposals: [proposal] };
  vi.spyOn(binding, "skills").mockResolvedValue({ role: "admin", ...lists });
  vi.spyOn(binding, "directory").mockResolvedValue({
    names: [{ id: author, name: "Ada" }],
    partial: false,
  });
  const read = vi.spyOn(binding, "skill").mockResolvedValue({
    role: "admin",
    skill: { ...proposal, instructions: "Steps\u202e", files: {}, replaces: false },
  });
  const services = webServices({ ...env, CARL_AGENT: binding }, Date.now);
  const request = new Request(`${origin}/app/skills`, { headers: { Cookie: owner.cookie } });
  const list = await skillsPage(request, services);
  if (list instanceof Response) throw new Error("Expected the list of skills");
  expect(list).toMatchObject({ skills: { admin: true, proposals: [{ proposedBy: "Ada" }] } });
  const page = await skillPage(request, services, { scope: "proposal", name: "abc234" });
  if (page instanceof Response) throw new Error("Expected a proposal");
  expect(page).toMatchObject({ page: { by: "Ada", skill: { name: "launch" } } });

  const listed = await renderPage(createElement(Skills, { loaderData: list }));
  expect(listed).toContain("Waiting for your review");
  expect(listed).toContain("Check with care");
  expect(listed).toContain('href="/app/skills/proposal/abc234?team=TSKILLREAD"');
  const review = await renderPage(createElement(Skill, { loaderData: page }));
  expect(review).toContain("Carl had read text from other people");
  expect(review).toContain("Steps\uFFFD");
  expect(review).toMatch(/<button[^>]*value="approve"/);
  // A member who proposed it can only withdraw it.
  if (!page.page) throw new Error("Expected a proposal");
  const own = { ...page, page: { ...page.page, admin: false } };
  const waiting = await renderPage(createElement(Skill, { loaderData: own }));
  expect(waiting).not.toContain('value="approve"');
  expect(waiting).toMatch(/value="reject"[^>]*>Withdraw/);
  read.mockClear();
  for (const params of [
    { scope: "proposal", name: "../x" },
    { scope: "someone-else", name: "launch" },
  ]) {
    await expect(skillPage(request, services, params)).resolves.toMatchObject({
      notice: expect.stringContaining("isn’t available") as string,
    });
  }
  expect(read).not.toHaveBeenCalled();
});

it("shows a new API token once, and other members' tokens to admins only", async () => {
  const owner = await signIn("ApiPage");
  mockSlackInstall("TAPIPAGE", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const binding = dashboardBinding();
  const row = { createdAt: 0, expiresAt: null, lastUsedAt: null };
  const own = { ...row, id: "abc234", name: "My script", memberId: memberId.parse("UApiPage") };
  const other = { ...row, id: "xyz567", name: "Old bot", memberId: memberId.parse("UOther") };
  vi.spyOn(binding, "apiTokens").mockResolvedValue({
    role: "admin",
    enabled: true,
    tokens: [own, { ...other, expiresAt: 1 }],
  });
  const change = vi
    .spyOn(binding, "changeApiTokens")
    .mockResolvedValue({ notice: "Token created.", token: "carl_fixture_secret" });
  const services = webServices({ ...env, CARL_AGENT: binding }, Date.now);
  const headers = { Cookie: owner.cookie, Origin: origin };
  const post = (fields: Record<string, string>) =>
    apiAction(
      new Request(`${origin}/app/api`, {
        method: "POST",
        headers,
        body: new URLSearchParams({ team: "TAPIPAGE", ...fields }),
      }),
      services,
    );
  const loaderData = await apiPage(new Request(`${origin}/app/api`, { headers }), services);
  if (loaderData instanceof Response) throw new Error("Expected the API page");
  const actionData = await post({ kind: "create", name: "My script", expires: "90" });
  if (actionData instanceof Response) throw new Error("Expected the new token");
  const sent = change.mock.calls[0]?.[0].change;
  expect(sent).toEqual({ kind: "create", name: "My script", expiresInDays: 90 });
  const created = await renderPage(createElement(ApiTokens, { loaderData, actionData }));
  expect(created).toContain("carl_fixture_secret");
  expect(created).toContain("Turn off API access");
  expect(created).toMatch(/Old bot.*Expired/s);

  const page = { ...loaderData, api: loaderData.api && { ...loaderData.api, admin: false } };
  const reloaded = await renderPage(createElement(ApiTokens, { loaderData: page }));
  expect(reloaded).not.toContain("carl_fixture_secret");
  expect(reloaded).not.toContain("Old bot");

  await expect(post({ kind: "revoke", id: "abc234" })).resolves.toHaveProperty("notice");
  await expect(post({ kind: "create", name: "", expires: "90" })).resolves.toHaveProperty("notice");
  expect(change).toHaveBeenCalledOnce();
});

/** An ID token as Slack signs it, for the workspace the person chose. */
const slackIdentity = (team: string, user: string) =>
  `header.${btoa(JSON.stringify({ "https://slack.com/team_id": team, "https://slack.com/user_id": user }))}.signature`;

it("opens a published page only for the Slack member and workspace that signed in", async () => {
  const slug = "a".repeat(32);
  const ticket = `https://carl-pages.test/p/TREADER/${slug}?t=fixture`;
  const binding = dashboardBinding();
  const open = vi.spyOn(binding, "openPage").mockResolvedValue(ticket);
  const services = webServices({ ...env, CARL_AGENT: binding }, Date.now);
  const request = (cookie: string, team = "TREADER", page = slug) =>
    new Request(`${origin}/open-page?${new URLSearchParams({ team, page }).toString()}`, {
      headers: { Cookie: cookie },
    });
  await expect(openPage(request(""), services)).resolves.toEqual({ state: "signed-out" });

  // This member never installed Carl, so they have no workspace on the dashboard.
  const { cookie } = await signIn("Reader", undefined, slackIdentity("TREADER", "UReader"));
  const opened = await openPage(request(cookie), services);
  if (!(opened instanceof Response)) throw new Error("Expected a redirect");
  expect(opened.headers.get("Location")).toBe(ticket);
  expect(open).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "TREADER",
    memberId: "UReader",
    page: slug,
  });

  // Another workspace, a token for someone else, and one Carl can't read never reach the agent.
  await expect(openPage(request(cookie, "TOTHER"), services)).resolves.toEqual({ state: "closed" });
  const other = await signIn("Swapped", undefined, slackIdentity("TREADER", "USomeoneElse"));
  await expect(openPage(request(other.cookie), services)).resolves.toEqual({ state: "closed" });
  const broken = await signIn("Broken");
  await expect(openPage(request(broken.cookie), services)).resolves.toEqual({ state: "closed" });
  await expect(openPage(request(cookie, "TREADER", "../x"), services)).resolves.toEqual({
    state: "missing",
  });
  expect(open).toHaveBeenCalledOnce();

  open.mockResolvedValue(undefined);
  await expect(openPage(request(cookie), services)).resolves.toEqual({ state: "closed" });
});

it("comes back to the page after signing in, and to nowhere else", async () => {
  const services = webServices(env, Date.now);
  const slug = "b".repeat(32);
  const post = (path: string, from = origin) =>
    signInToPage(
      new Request(`${origin}${path}`, {
        method: "POST",
        headers: { Origin: from, "cf-connecting-ip": nextSignInIp() },
      }),
      services,
    );
  const finish = async (path: string) => {
    const started = await post(path);
    expect(started.status).toBe(303);
    const state = new URL(started.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const query = new URLSearchParams({ state, code: "slack-code-fixture" });
    const callback = await send(`/api/auth/callback/slack?${query.toString()}`, {
      headers: { Cookie: cookiePairs(started), "cf-connecting-ip": "192.0.2.4" },
    });
    return callback.headers.get("Location");
  };
  await signIn("Return");
  const path = `/open-page?team=TRETURN&page=${slug}`;
  await expect(finish(`${path}&next=https://evil.example`)).resolves.toBe(path);
  await expect(finish("/open-page?team=//evil.example&page=x")).resolves.toBe("/app");
  expect((await post(path, "https://evil.example")).status).toBe(403);
});

it("lists published pages and lets admins remove them and turn public links off", async () => {
  const owner = await signIn("PagesPage");
  mockSlackInstall("TPAGESPAGE", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const binding = dashboardBinding();
  const page = {
    id: "abc234",
    own: true,
    owner: memberId.parse("UPagesPage"),
    title: "Plan <b>",
    link: "https://carl-pages.test/p/TPAGESPAGE/x",
    latest: 2,
    members: true,
    public: true,
    updatedAt: 0,
    expiresAt: 90 * 86_400_000,
  };
  const hidden = { ...page, id: "xyz567", own: false, title: null, members: false, public: false };
  const read = vi.spyOn(binding, "pages").mockResolvedValue({
    role: "admin",
    overview: {
      publicLinks: true,
      pages: [page, { ...hidden, owner: memberId.parse("UOther") }],
    },
  });
  const change = vi.spyOn(binding, "changePages").mockResolvedValue({ notice: "Saved." });
  const services = webServices({ ...env, CARL_AGENT: binding }, Date.now);
  const headers = { Cookie: owner.cookie, Origin: origin };
  const load = () => pagesPage(new Request(`${origin}/app/pages`, { headers }), services);
  const loaderData = await load();
  if (loaderData instanceof Response) throw new Error("Expected the pages");
  const shown = await renderPage(createElement(Pages, { loaderData }));
  expect(shown).toContain("Plan &lt;b&gt;");
  expect(shown).toContain("Private page");
  expect(shown).toContain("End public access");
  expect(shown).toContain("Turn off public links");

  const post = (fields: Record<string, string>) =>
    pagesAction(
      new Request(`${origin}/app/pages`, {
        method: "POST",
        headers,
        body: new URLSearchParams({ team: "TPAGESPAGE", ...fields }),
      }),
      services,
    );
  await post({ kind: "public", enabled: "off" });
  expect(change.mock.lastCall?.[0].change).toEqual({ kind: "public", enabled: false });
  await post({ kind: "delete", id: "abc234", confirm: "yes" });
  expect(change.mock.lastCall?.[0].change).toEqual({ kind: "delete", id: "abc234" });
  // Deleting needs its confirmation, and nothing here can share a page.
  await post({ kind: "delete", id: "abc234" });
  await post({ kind: "share_public", id: "abc234" });
  expect(change).toHaveBeenCalledTimes(2);

  read.mockResolvedValue({ role: "member" });
  await expect(load()).resolves.toMatchObject({ notice: "Pages aren't set up for Carl yet." });
});

async function renderPage(element: ReactNode) {
  const handler = createStaticHandler([{ path: "/app/skills", element }]);
  const context = await handler.query(new Request(`${origin}/app/skills`));
  if (context instanceof Response) throw new Error("Expected a page");
  const router = createStaticRouter(handler.dataRoutes, context);
  return new Response(
    await renderToReadableStream(createElement(StaticRouterProvider, { router, context })),
  ).text();
}

function dashboardBinding(): ConnectionsBinding {
  return {
    list: () => Promise.resolve({ role: "ineligible", connections: [], notSetUp: [] }),
    run: () => Promise.resolve({ kind: "message", text: "Unavailable" }),
    detail: () => Promise.resolve({ role: "ineligible" }),
    settings: () => Promise.resolve({ role: "ineligible" }),
    directory: () => Promise.resolve(undefined),
    changeSettings: () => Promise.resolve({ notice: "Unavailable" }),
    skills: () => Promise.resolve({ role: "ineligible" }),
    skill: () => Promise.resolve({ role: "ineligible" }),
    changeSkill: () => Promise.resolve({ notice: "Unavailable" }),
    pages: () => Promise.resolve({ role: "ineligible" }),
    changePages: () => Promise.resolve({ notice: "Unavailable" }),
    openPage: () => Promise.resolve(undefined),
    apiTokens: () => Promise.resolve({ role: "ineligible" }),
    changeApiTokens: () => Promise.resolve({ notice: "Unavailable" }),
    schedules: () => Promise.resolve({ role: "ineligible" }),
    activity: () => Promise.resolve({ role: "ineligible" }),
    audit: () => Promise.resolve({ role: "ineligible" }),
    auditExport: () => Promise.resolve({ role: "ineligible" }),
    wipePreview: () => Promise.resolve({ role: "ineligible" }),
    changeWipe: () => Promise.resolve({ notice: "Unavailable" }),
    taskDefaults: () => Promise.resolve({ role: "ineligible" }),
    createSchedule: () => Promise.resolve({ notice: "Unavailable" }),
    learnedFacts: () => Promise.resolve(undefined),
    forgetLearnedFact: () => Promise.resolve({ notice: "Unavailable" }),
    changeSchedule: () => Promise.resolve({ notice: "Unavailable" }),
  };
}

it("binds dashboard reads and writes to the signed-in organization's workspace", async () => {
  const a = await signIn("ScopeA");
  const b = await signIn("ScopeB");
  for (const [owner, team] of [
    [a, "TSCOPEA"],
    [b, "TSCOPEB"],
  ] as const) {
    mockSlackInstall(team, () => HttpResponse.json({ ok: true }));
    const install = await startInstall(owner);
    expect((await installCallback(install.cookie, install.state)).status).toBe(302);
  }
  const binding = dashboardBinding();
  const settings = vi.spyOn(binding, "settings");
  const activity = vi.spyOn(binding, "activity");
  const audit = vi.spyOn(binding, "audit");
  const schedules = vi.spyOn(binding, "schedules");
  const list = vi.spyOn(binding, "list");
  const detail = vi.spyOn(binding, "detail");
  const defaults = vi.spyOn(binding, "taskDefaults");
  const skills = vi.spyOn(binding, "skills");
  const skill = vi.spyOn(binding, "skill");
  const tokens = vi.spyOn(binding, "apiTokens");
  const services = webServices({ ...env, CARL_AGENT: binding }, Date.now);
  const request = new Request(`${origin}/app?team=TSCOPEA&installed=1&org=${a.org}`, {
    headers: { Cookie: b.cookie },
  });
  const id = "c_aaaaaaaa";
  const caller = { workspaceId: "TSCOPEB", memberId: "UScopeB", orgId: b.org };
  await expect(overviewPage(request, services)).resolves.toMatchObject({
    team: "TSCOPEB",
    active: { workspaces: [{ teamId: "TSCOPEB" }] },
  });
  await settingsPage(request, services, "channels");
  await activityPage(request, services);
  const context = new RouterContextProvider();
  context.set(servicesContext, () => services);
  await auditLoader({ request, context });
  await schedulesPage(request, services);
  await connectionsPage(request, services);
  await connectionPage(request, services, id);
  await newTaskPage(request, services, "own");
  await skillsPage(request, services);
  await apiPage(request, services);
  await skillPage(request, services, { scope: "personal", name: "my-notes" });
  for (const read of [settings, activity, schedules, list, defaults, skills, tokens]) {
    expect(read).toHaveBeenCalled();
    for (const args of read.mock.calls) expect(args).toEqual([caller]);
  }
  expect(audit).toHaveBeenCalledExactlyOnceWith({ ...caller, filter: "all" });
  expect(detail).toHaveBeenCalledExactlyOnceWith({ ...caller, id });
  expect(skill).toHaveBeenCalledExactlyOnceWith({
    ...caller,
    target: { scope: "personal", name: "my-notes" },
  });

  const writes = [
    [settingsAction, "changeSettings", { kind: "instructions", text: "Foreign instructions" }],
    [
      settingsAction,
      "forgetLearnedFact",
      {
        kind: "forget-learned-fact",
        id: "1",
        query: "",
        confirm: "yes",
      },
    ],
    [schedulesAction, "changeSchedule", { action: "delete", scheduleId: "abc234", confirm: "yes" }],
    [connectionsAction, "run", { intent: "disconnect", id, confirm: "yes" }],
    [skillsAction, "changeSkill", { kind: "add", scope: "workspace", name: "weekly-report" }],
    [apiAction, "changeApiTokens", { kind: "create", name: "Script", expires: "never" }],
    [
      newTaskAction,
      "createSchedule",
      {
        prompt: "Check open issues",
        repeat: repeats[0]?.value ?? "",
        time: "09:00",
        connection: "",
        to: "me",
      },
    ],
  ] as const;
  for (const [action, method, fields] of writes) {
    const spy = vi.spyOn(binding, method);
    const form = new Request(request.url, {
      method: "POST",
      headers: { Cookie: b.cookie, Origin: origin },
      body: new URLSearchParams({ team: "TSCOPEA", ...fields }),
    });
    await expect(action(form, services)).resolves.toEqual({
      notice:
        "Sign in with a full member account for this Slack workspace. An admin may also have limited who can use Carl.",
    });
    expect(spy).not.toHaveBeenCalled();
  }
});

const openRouterTeam = "TROUTER";
const openRouterKey = "sk-or-v1-fixture-dashboard-secret";
const openRouterExchange = "https://openrouter.ai/api/v1/auth/keys";

async function openRouterDashboard() {
  const owner = await signIn("WebOpenRouter");
  mockSlackInstall(openRouterTeam, () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  let role: "admin" | "member" = "admin";
  const settings: ConnectionsBinding["settings"] = () =>
    Promise.resolve({
      role,
      instructions: "",
      model: { current: { provider: "openrouter", id: "test-model" }, source: "default" },
      aiMode: { mode: "own" },
      spend: { member: { spent: microUsd(0), limit: undefined, remaining: undefined } },
      memory: { facts: [], total: 0 },
      receipts: [],
      modelKeys: { storage: true, providers: [{ provider: "openrouter", status: "unset" }] },
    });
  const changeSettings = vi
    .fn<ConnectionsBinding["changeSettings"]>()
    .mockResolvedValue({ notice: "Key saved.", keySaved: true });
  const bindings = { ...env, CARL_AGENT: { ...dashboardBinding(), settings, changeSettings } };
  const start = (requestOrigin = origin, team = openRouterTeam) =>
    app.fetch(
      new Request(`${origin}/app/model/openrouter/start`, {
        method: "POST",
        headers: { Origin: requestOrigin, Cookie: owner.cookie },
        body: new URLSearchParams({ team }),
      }),
      bindings,
    );
  return {
    owner,
    start,
    changeSettings,
    revokeAdmin() {
      role = "member";
    },
    async authorize() {
      const response = await start();
      expect(response.status).toBe(303);
      const authorization = new URL(response.headers.get("Location") ?? "", origin);
      expect(authorization.origin + authorization.pathname).toBe("https://openrouter.ai/auth");
      const callbackUrl = authorization.searchParams.get("callback_url");
      if (!callbackUrl) throw new Error("Expected an OpenRouter callback URL");
      const nonce = new URL(callbackUrl).pathname.split("/").at(-1) ?? "";
      expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
      expect(callbackUrl).toBe(
        `${origin}/app/model/openrouter/callback/${openRouterTeam}/${nonce}`,
      );
      const callback = `${callbackUrl}?code=openrouter-code-fixture`;
      return { authorization, callbackUrl, callback, nonce };
    },
    finish: (callback: string, cookie = owner.cookie) =>
      app.fetch(new Request(callback, { headers: { Cookie: cookie } }), bindings),
    async expectNotice(response: Response, message: string, team: string | null = openRouterTeam) {
      expect(response.status).toBe(303);
      const url = new URL(response.headers.get("Location") ?? "", origin);
      expect(url.pathname).toBe("/app/model");
      expect(url.searchParams.get("team")).toBe(team);
      expect(url.href).not.toContain(openRouterKey);
      expect(url.href).not.toContain("openrouter-code-fixture");
      expect(await response.text()).not.toContain(openRouterKey);
      const context = new RouterContextProvider();
      context.set(servicesContext, () => webServices(bindings, Date.now));
      await expect(
        modelLoader({
          request: new Request(url, { headers: { Cookie: owner.cookie } }),
          context,
        }),
      ).resolves.toMatchObject({ openRouter: { notice: message } });
    },
  };
}

it("exchanges a random S256 verifier once across parallel callbacks and uses the pasted-key save", async () => {
  const dashboard = await openRouterDashboard();
  const { authorization, callback, nonce } = await dashboard.authorize();
  const second = await dashboard.authorize();
  const challenge = authorization.searchParams.get("code_challenge");
  expect(challenge).toMatch(/^[\w-]{43}$/);
  expect(second.authorization.searchParams.get("code_challenge")).not.toBe(challenge);
  expect(second.nonce).not.toBe(nonce);
  expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
  const exchanges = vi.fn<() => void>();
  network.use(
    http.post(openRouterExchange, async ({ request }) => {
      exchanges();
      const payload = await request.json();
      if (
        !payload ||
        typeof payload !== "object" ||
        !("code_verifier" in payload) ||
        typeof payload.code_verifier !== "string"
      ) {
        throw new Error("Expected a PKCE verifier");
      }
      expect(payload).toEqual({
        code: "openrouter-code-fixture",
        code_verifier: payload.code_verifier,
        code_challenge_method: "S256",
      });
      expect(payload.code_verifier).toMatch(/^[\w-]{43}$/);
      expect(createHash("sha256").update(payload.code_verifier).digest("base64url")).toBe(
        challenge,
      );
      expect(authorization.href).not.toContain(payload.code_verifier);
      return HttpResponse.json({ key: openRouterKey });
    }),
  );

  const responses = await Promise.all([dashboard.finish(callback), dashboard.finish(callback)]);
  expect(exchanges).toHaveBeenCalledTimes(1);
  expect(dashboard.changeSettings).toHaveBeenCalledExactlyOnceWith({
    workspaceId: openRouterTeam,
    memberId: "UWebOpenRouter",
    orgId: dashboard.owner.org,
    action: { kind: "save-key", provider: "openrouter", key: openRouterKey },
  });
  expect(responses.map((response) => response.headers.get("Referrer-Policy"))).toEqual([
    "no-referrer",
    "no-referrer",
  ]);
  const saved = responses.find((response) =>
    response.headers.get("Location")?.includes("openrouter=saved"),
  );
  const replay = responses.find((response) =>
    response.headers.get("Location")?.includes("openrouter=expired"),
  );
  if (!saved || !replay) throw new Error("Expected one saved key and one rejected callback");
  await dashboard.expectNotice(saved, providerKeySavedNotice);
  await dashboard.expectNotice(replay, "Start OpenRouter sign-in again.");
});

it("rejects an OpenRouter callback with the wrong nonce or dashboard session", async () => {
  const dashboard = await openRouterDashboard();
  const { callback, nonce } = await dashboard.authorize();
  const wrongNonce = callback.replace(`/${nonce}?`, `/${crypto.randomUUID()}?`);
  const otherSession = await signIn("WebOpenRouter");
  const exchange = vi.fn(() => HttpResponse.json({ key: openRouterKey }));
  network.use(http.post(openRouterExchange, exchange));
  await dashboard.expectNotice(
    await dashboard.finish(wrongNonce),
    "Start OpenRouter sign-in again.",
  );
  await dashboard.expectNotice(
    await dashboard.finish(callback, otherSession.cookie),
    "Start OpenRouter sign-in again.",
  );
  expect(exchange).not.toHaveBeenCalled();
  expect(dashboard.changeSettings).not.toHaveBeenCalled();
});

it("keeps an OpenRouter verifier with its workspace within the same dashboard session", async () => {
  const dashboard = await openRouterDashboard();
  const otherTeam = "TROUTERSECOND";
  mockSlackInstall(otherTeam, () => HttpResponse.json({ ok: true }));
  const install = await startInstall(dashboard.owner);
  expect((await installCallback(install.cookie, install.state)).status).toBe(302);

  const { callback } = await dashboard.authorize();
  const exchange = vi.fn(() => HttpResponse.json({ key: openRouterKey }));
  network.use(http.post(openRouterExchange, exchange));
  await dashboard.expectNotice(
    await dashboard.finish(callback.replace(`/${openRouterTeam}/`, `/${otherTeam}/`)),
    "Start OpenRouter sign-in again.",
    otherTeam,
  );
  expect(exchange).not.toHaveBeenCalled();
  expect(dashboard.changeSettings).not.toHaveBeenCalled();
  await dashboard.expectNotice(await dashboard.finish(callback), providerKeySavedNotice);
  expect(dashboard.changeSettings).toHaveBeenCalledExactlyOnceWith({
    workspaceId: openRouterTeam,
    orgId: dashboard.owner.org,
    memberId: "UWebOpenRouter",
    action: { kind: "save-key", provider: "openrouter", key: openRouterKey },
  });
});

it("rejects an expired OpenRouter verifier before exchange", async () => {
  const dashboard = await openRouterDashboard();
  const { callback, nonce } = await dashboard.authorize();
  await env.DB.prepare("UPDATE verification SET expires_at = 0 WHERE id = ?")
    .bind(`openrouter-pkce:${nonce}`)
    .run();
  const exchange = vi.fn(() => HttpResponse.json({ key: openRouterKey }));
  network.use(http.post(openRouterExchange, exchange));
  await dashboard.expectNotice(await dashboard.finish(callback), "Start OpenRouter sign-in again.");
  expect(exchange).not.toHaveBeenCalled();
  expect(dashboard.changeSettings).not.toHaveBeenCalled();
});

it("checks the POST origin and rejects OpenRouter sign-in if admin access is missing or revoked", async () => {
  const dashboard = await openRouterDashboard();
  expect((await dashboard.start("https://other.example")).status).toBe(403);
  const { callback } = await dashboard.authorize();
  dashboard.revokeAdmin();
  const exchange = vi.fn(() => HttpResponse.json({ key: openRouterKey }));
  network.use(http.post(openRouterExchange, exchange));
  const unavailable = "A workspace admin with key storage enabled can connect OpenRouter.";
  await dashboard.expectNotice(await dashboard.start(), unavailable);
  await dashboard.expectNotice(await dashboard.finish(callback), unavailable);
  expect(exchange).not.toHaveBeenCalled();
  expect(dashboard.changeSettings).not.toHaveBeenCalled();
});

it("cleans up expired OpenRouter verifiers on start and keeps unrelated verification rows", async () => {
  const dashboard = await openRouterDashboard();
  const expired = "openrouter-pkce:expired-fixture";
  const live = "openrouter-pkce:live-fixture";
  const unrelated = "openrouter-pkce;other-verification-fixture";
  const insert = env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expires_at) VALUES (?, ?, ?, ?)",
  );
  await env.DB.batch([
    insert.bind(expired, "fixture", "fixture", 0),
    insert.bind(live, "fixture", "fixture", Date.now() + 60_000),
    insert.bind(unrelated, "fixture", "fixture", 0),
  ]);

  const { nonce } = await dashboard.authorize();
  const started = `openrouter-pkce:${nonce}`;
  const { results } = await env.DB.prepare("SELECT id FROM verification WHERE id IN (?, ?, ?, ?)")
    .bind(expired, live, unrelated, started)
    .all<{ id: string }>();
  expect(results.map(({ id }) => id).sort()).toEqual([live, unrelated, started].sort());
});

it("rejects an empty OpenRouter team field on start", async () => {
  const dashboard = await openRouterDashboard();
  await dashboard.expectNotice(
    await dashboard.start(origin, ""),
    "A workspace admin with key storage enabled can connect OpenRouter.",
    null,
  );
});

it.each([
  ["HTTP error", () => HttpResponse.json({ key: openRouterKey }, { status: 403 })],
  ["non-JSON response", () => HttpResponse.text("not JSON")],
  ["missing key", () => HttpResponse.json({})],
] as const)(
  "shows an exchange error for %s and consumes the verifier without saving",
  async (_, respond) => {
    const dashboard = await openRouterDashboard();
    const { callback } = await dashboard.authorize();
    const exchange = vi.fn(respond);
    network.use(http.post(openRouterExchange, exchange));
    await dashboard.expectNotice(
      await dashboard.finish(callback),
      "Couldn't connect to OpenRouter. Try signing in again.",
    );
    await dashboard.expectNotice(
      await dashboard.finish(callback),
      "Start OpenRouter sign-in again.",
    );
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(dashboard.changeSettings).not.toHaveBeenCalled();
  },
);

it("shows a cancellation and a key check failure on the model page", async () => {
  const dashboard = await openRouterDashboard();
  const { callbackUrl } = await dashboard.authorize();
  const cancelled = `${callbackUrl}?error=access_denied`;
  const exchange = vi.fn(() => HttpResponse.json({ key: openRouterKey }));
  network.use(http.post(openRouterExchange, exchange));
  await dashboard.expectNotice(
    await dashboard.finish(cancelled),
    "OpenRouter sign-in was cancelled.",
  );
  expect(exchange).not.toHaveBeenCalled();

  const { callback } = await dashboard.authorize();
  dashboard.changeSettings.mockResolvedValueOnce({ notice: "That key didn't work." });
  await dashboard.expectNotice(
    await dashboard.finish(callback),
    "Couldn't save the OpenRouter key. Try signing in again.",
  );
  expect(dashboard.changeSettings).toHaveBeenCalledTimes(1);
});

it("loads Activity with optional channel names and handles unavailable or ineligible RPCs", async () => {
  const owner = await signIn("WebActivity");
  mockSlackInstall("TACTIVITY", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const activity = vi.fn<ConnectionsBinding["activity"]>();
  const directory = vi.fn<ConnectionsBinding["directory"]>();
  const services = webServices(
    { ...env, CARL_AGENT: { ...dashboardBinding(), activity, directory } },
    Date.now,
  );
  const request = new Request(`${origin}/app/activity?team=TACTIVITY`, {
    headers: { Cookie: owner.cookie },
  });
  const session = await services.auth.session(request.headers);
  if (!session?.org) throw new Error("Expected a signed-in organization");
  const item = {
    taskId: taskId.parse("activity-loaded-task"),
    kind: "message",
    status: "done",
    channelId: "C_NAMED",
    link: "https://example.slack.com/archives/recent",
    tool: null,
    connection: null,
    startedAt: 1,
    updatedAt: 2,
  } as const;
  activity.mockResolvedValue({
    role: "member",
    rows: [
      { ...item, cost: microUsd(123_000) },
      { ...item, taskId: taskId.parse("dm"), channelId: "D_HIDDEN", link: "http://example.test" },
      { ...item, taskId: taskId.parse("private"), channelId: "G_HIDDEN" },
      { ...item, taskId: taskId.parse("scheduled"), kind: "schedule", prompt: "Check open issues" },
      { ...item, taskId: taskId.parse("test"), kind: "test" },
    ],
  });
  directory.mockResolvedValue({ names: [{ id: "C_NAMED", name: "general" }], partial: false });
  const data = await activityPage(request, services);
  expect(data).toMatchObject({
    rows: [
      { title: "You asked in #general", cost: 123_000, link: item.link },
      { title: "You messaged Carl", cost: undefined, link: null },
      { title: "You asked in a channel" },
      { title: "Check open issues" },
      { title: "Test run of a scheduled task" },
    ],
  });
  expect(JSON.stringify(data)).not.toContain("G_HIDDEN");
  expect(activity).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: "TACTIVITY", orgId: session.org.id }),
  );
  directory.mockRejectedValueOnce(new Error("Directory down"));
  const withoutNames = await activityPage(request, services);
  if (withoutNames instanceof Response) throw new Error("Expected Activity");
  expect(withoutNames.rows?.[0]).toMatchObject({
    taskId: item.taskId,
    title: "You asked in a channel",
  });
  activity.mockRejectedValueOnce(new Error("Activity down"));
  await expect(activityPage(request, services)).resolves.toMatchObject({
    notice: "This page isn't available right now. Use Carl in Slack.",
    rows: undefined,
  });
  activity.mockResolvedValueOnce({ role: "ineligible" });
  await expect(activityPage(request, services)).resolves.toMatchObject({
    notice:
      "Sign in with a full member account for this Slack workspace. An admin may also have limited who can use Carl.",
    rows: undefined,
  });
});

it("redirects old billing returns with the entire query and leaves install results on Overview", async () => {
  const returned = await send("/app?checkout=success&team=TEXAMPLE");
  expect(returned.status).toBe(302);
  expect(returned.headers.get("Location")).toBe("/app/billing?checkout=success&team=TEXAMPLE");
  expect((await send("/app?installed=1&team=TEXAMPLE")).headers.get("Location")).toBeNull();
  expect((await send("/app?github=linked")).headers.get("Location")).toBeNull();
});

it("posts settings to the binding with the session's Slack identity, then reads the saved state", async () => {
  const owner = await signIn("WebSettings");
  mockSlackInstall("TSETTINGS", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  let instructions = "";
  const settings = vi.fn<ConnectionsBinding["settings"]>(() =>
    Promise.resolve({
      role: "admin",
      instructions,
      model: { current: { provider: "anthropic", id: "test-model" }, source: "default" },
      aiMode: undefined,
      spend: { member: { spent: microUsd(0), limit: undefined, remaining: undefined } },
      memory: { facts: [], total: 0 },
      receipts: [],
    }),
  );
  const changeSettings = vi.fn<ConnectionsBinding["changeSettings"]>(({ action }) => {
    if (action.kind === "instructions") instructions = action.text;
    return Promise.resolve({ notice: "Workspace instructions saved." });
  });
  const directory = vi.fn<ConnectionsBinding["directory"]>(() =>
    Promise.resolve({ names: [{ id: "CONE", name: "general" }], partial: false }),
  );
  const services = webServices(
    {
      ...env,
      CARL_AGENT: { ...dashboardBinding(), settings, changeSettings, directory },
    },
    Date.now,
  );
  const url = `${origin}/app/instructions?team=TSETTINGS`;
  const headers = { Cookie: owner.cookie, Origin: origin };
  const submit = (body: Record<string, string>, requestOrigin = origin) =>
    settingsAction(
      new Request(url, {
        method: "POST",
        headers: { ...headers, Origin: requestOrigin },
        body: new URLSearchParams(body),
      }),
      services,
    );
  const fields = { team: "TSETTINGS", kind: "instructions", text: "Use plain language." };
  expect(await submit(fields, "https://foreign.test")).toMatchObject({ status: 403 });
  await submit({ ...fields, team: "TFORGED" });
  await submit({ team: fields.team, kind: "remove-key", provider: "openai" });
  expect(changeSettings).not.toHaveBeenCalled();
  await expect(submit({ ...fields, memberId: "UFORGED", orgId: "forged" })).resolves.toEqual({
    notice: "Workspace instructions saved.",
  });
  const caller = { workspaceId: "TSETTINGS", memberId: "UWebSettings", orgId: owner.org };
  expect(changeSettings).toHaveBeenCalledTimes(1);
  expect(changeSettings).toHaveBeenCalledWith({
    ...caller,
    action: { kind: "instructions", text: fields.text },
  });
  await expect(settingsPage(new Request(url, { headers }), services)).resolves.toMatchObject({
    team: "TSETTINGS",
    settings: { instructions: fields.text },
  });
  expect(settings).toHaveBeenCalledTimes(1);
  expect(settings).toHaveBeenCalledWith(caller);

  const picked = new FormData();
  for (const [name, value] of [
    ["team", fields.team],
    ["kind", "learning"],
    ["channels", "CONE"],
    ["channels", "CTWO"],
  ] as const)
    picked.append(name, value);
  await settingsAction(new Request(url, { method: "POST", headers, body: picked }), services);
  expect(changeSettings).toHaveBeenLastCalledWith({
    ...caller,
    action: { kind: "learning", channels: ["CONE", "CTWO"] },
  });
  directory.mockRejectedValueOnce(new Error("Slack is busy"));
  const withoutNames = await settingsPage(new Request(url, { headers }), services, "channels");
  expect(withoutNames).toMatchObject({ settings: { role: "admin" }, names: undefined });
  await expect(
    settingsPage(new Request(url, { headers }), services, "channels"),
  ).resolves.toMatchObject({ names: { names: [{ id: "CONE", name: "general" }] } });

  const secret = "sk-fixture-web-key-that-must-not-echo";
  changeSettings.mockRejectedValueOnce(new Error(secret));
  const log = vi.spyOn(console, "error");
  try {
    const result = await submit({
      team: fields.team,
      kind: "save-key",
      provider: "openai",
      key: secret,
    });
    expect(result).toEqual({ notice: "This page isn't available right now. Use Carl in Slack." });
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  } finally {
    log.mockRestore();
  }
});

it("loads learned facts for the selected workspace and posts confirmed Forget as the signed-in member", async () => {
  const owner = await signIn("WebMemory");
  mockSlackInstall("TMEMORY", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const settings: ConnectionsBinding["settings"] = () =>
    Promise.resolve({
      role: "member",
      instructions: "",
      model: { current: { provider: "anthropic", id: "test-model" }, source: "default" },
      aiMode: undefined,
      spend: { member: { spent: microUsd(0), limit: undefined, remaining: undefined } },
      memory: { facts: [], total: 1 },
      receipts: [],
    });
  const names = { names: [{ id: "CONE", name: "general" }], partial: false };
  const learned = {
    facts: [
      {
        id: 7,
        text: "Atlas is live.",
        channel: "CONE",
        permalink: "https://team.slack.com/archives/CONE/p1",
        observed_at: 1,
      },
    ],
    more: false,
  };
  const learnedFacts = vi.fn<ConnectionsBinding["learnedFacts"]>().mockResolvedValue(learned);
  const forgetLearnedFact = vi
    .fn<ConnectionsBinding["forgetLearnedFact"]>()
    .mockResolvedValue({ notice: "Fact forgotten." });
  const binding = {
    ...dashboardBinding(),
    settings,
    directory: () => Promise.resolve(names),
    learnedFacts,
    forgetLearnedFact,
  };
  const context = new RouterContextProvider();
  context.set(servicesContext, () => webServices({ ...env, CARL_AGENT: binding }, Date.now));
  const query = "a".repeat(200);
  const url = `${origin}/app/memory?team=TMEMORY`;
  const headers = { Cookie: owner.cookie, Origin: origin };
  const request = new Request(url, { headers });
  const caller = { workspaceId: "TMEMORY", memberId: "UWebMemory", orgId: owner.org };
  await expect(memoryLoader({ request, context })).resolves.toMatchObject({
    team: "TMEMORY",
    names,
    settings: { role: "member", memory: { total: 1 } },
    learned,
  });
  expect(learnedFacts).toHaveBeenCalledExactlyOnceWith({ ...caller, query: "" });

  const fields = { kind: "forget-learned-fact", team: "TMEMORY", id: "7", query: "" };
  const submit = (body: Record<string, string>, requestOrigin = origin) =>
    memoryAction({
      request: new Request(url, {
        method: "POST",
        headers: { ...headers, Origin: requestOrigin },
        body: new URLSearchParams(body),
      }),
      context,
    });
  const confirmed = { ...fields, confirm: "yes", memberId: "UFORGED", orgId: "forged" };
  await expect(submit(confirmed, "https://foreign.test")).resolves.toMatchObject({ status: 403 });
  await submit(fields);
  await submit({ ...confirmed, team: "TFORGED" });
  await submit({ ...confirmed, id: "0" });
  expect(forgetLearnedFact).not.toHaveBeenCalled();
  await expect(submit(confirmed)).resolves.toEqual({ notice: "Fact forgotten." });
  expect(forgetLearnedFact).toHaveBeenCalledExactlyOnceWith({ ...caller, id: 7 });

  // The words someone searches for stay in the form post, never in an address analytics can see.
  const search = { kind: "search-learned-facts", team: "TMEMORY", query };
  learnedFacts.mockClear();
  await expect(submit(search)).resolves.toMatchObject({ search: { query, learned } });
  await expect(submit({ ...search, query: "x".repeat(201) })).resolves.toEqual({
    notice: "Check the value and try again.",
  });
  await expect(submit({ ...confirmed, query })).resolves.toEqual({
    notice: "Fact forgotten.",
    search: { query, learned },
  });
  expect(learnedFacts.mock.calls).toEqual([[{ ...caller, query }], [{ ...caller, query }]]);

  const fallback = {
    settings: { role: "member", memory: { total: 1 } },
    names,
    learned: undefined,
  };
  learnedFacts.mockRejectedValueOnce(new Error("Agent unavailable"));
  await expect(memoryLoader({ request, context })).resolves.toMatchObject(fallback);
  forgetLearnedFact.mockRejectedValueOnce(new Error("Agent unavailable"));
  await expect(submit(confirmed)).resolves.toEqual({
    notice: "This page isn't available right now. Use Carl in Slack.",
  });
});

it("keeps billing available and shows Slack fallback when the agent is missing or fails", async () => {
  const owner = await signIn("WebFallback");
  mockSlackInstall("TFALLBACK", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const failing = {
    ...dashboardBinding(),
    list: vi.fn<ConnectionsBinding["list"]>().mockRejectedValue(new Error("Unavailable")),
    detail: vi.fn<ConnectionsBinding["detail"]>().mockRejectedValue(new Error("Unavailable")),
    settings: vi.fn<ConnectionsBinding["settings"]>().mockRejectedValue(new Error("Unavailable")),
    schedules: vi.fn<ConnectionsBinding["schedules"]>().mockRejectedValue(new Error("Unavailable")),
  };
  for (const bindings of [env, { ...env, CARL_AGENT: failing }]) {
    const services = webServices(bindings, Date.now);
    const request = (path: string) =>
      new Request(`${origin}/app${path}?team=TFALLBACK`, {
        headers: { Cookie: owner.cookie },
      });
    const fallback = { notice: "This page isn't available right now. Use Carl in Slack." };
    await expect(settingsPage(request("/model"), services)).resolves.toMatchObject(fallback);
    await expect(schedulesPage(request("/schedules"), services)).resolves.toMatchObject(fallback);
    await expect(connectionsPage(request("/connections"), services)).resolves.toMatchObject({
      available: false,
    });
    await expect(
      connectionPage(request("/connections/c_aaaaaaaa"), services, "c_aaaaaaaa"),
    ).resolves.toMatchObject(fallback);
    await expect(overviewPage(request(""), services)).resolves.toMatchObject({
      overview: fallback,
    });
    await expect(appPage(request("/billing"), services)).resolves.toMatchObject({
      active: { balance: 0 },
    });
  }
});

it.each([
  ["github", "GitHub"],
  ["slack", "Slack message"],
] as const)("labels %s runs in the dashboard schedule history", async (trigger, label) => {
  const loaderData = {
    team: workspaceId.parse("TREADY"),
    added: undefined,
    schedules: [
      {
        id: "abcdef",
        prompt: "Summarize new issues",
        schedule: "On GitHub issue opened in acme/api",
        tz: "UTC",
        status: "active",
        nextFireAt: null,
        model: { provider: "anthropic", id: "claude-opus-5-5" },
        connections: ["Linear", "GitHub"],
        runs: [{ occurrence: 1, trigger, outcome: "done", cost: 0, permalink: null }],
      },
    ],
  } satisfies Parameters<typeof Schedules>[0]["loaderData"];
  const handler = createStaticHandler([
    {
      path: "/app/schedules",
      element: createElement(Schedules, { loaderData }),
    },
  ]);
  const context = await handler.query(new Request(`${origin}/app/schedules`));
  if (context instanceof Response) throw new Error("Expected a schedules page");
  const router = createStaticRouter(handler.dataRoutes, context);
  const stream = await renderToReadableStream(
    createElement(StaticRouterProvider, { router, context }),
  );

  const html = await new Response(stream).text();
  expect(html).toContain(`<td>${label}</td>`);
  expect(html).toContain("Linear, GitHub");
});

it("sets up a ready-made task with a connected tool, then shows it on the schedules page", async () => {
  const owner = await signIn("ReadyMade");
  mockSlackInstall("TREADY", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const linear = { id: "c_aaaaaaaa", name: "Linear", host: "mcp.linear.app", private: false };
  const list = vi.fn<ConnectionsBinding["list"]>(() =>
    Promise.resolve({
      role: "member",
      connections: [
        { ...linear, status: "active", preset: "linear" },
        { ...linear, id: "c_bbbbbbbb", name: "Old Asana", status: "needs_auth", preset: "asana" },
        { ...linear, id: "c_cccccccc", name: "Our server", status: "active", preset: null },
      ],
      notSetUp: ["gmail", "hubspot"],
    }),
  );
  const directory = vi.fn<ConnectionsBinding["directory"]>(() =>
    Promise.resolve({
      names: [
        { id: "CIN", name: "general", joined: true },
        { id: "COUT", name: "random" },
        { id: "CNOTTHEIRS", name: "finance", joined: true },
      ],
      partial: false,
    }),
  );
  let memberChannels: readonly string[] | undefined = ["CIN", "COUT"];
  const createSchedule = vi.fn<ConnectionsBinding["createSchedule"]>(() =>
    Promise.resolve({ created: "abcdef" }),
  );
  const services = webServices(
    {
      ...env,
      CARL_AGENT: {
        ...dashboardBinding(),
        list,
        directory,
        createSchedule,
        taskDefaults: () =>
          Promise.resolve({
            role: "member",
            tz: "Africa/Lagos",
            cost: microUsd(50_000),
            models: [
              { spec: { provider: "anthropic", id: "claude-opus-5-5" }, cost: microUsd(80_000) },
            ],
            memberChannels,
          }),
        schedules: () =>
          Promise.resolve({
            role: "member",
            schedules: [
              {
                id: "abcdef",
                prompt: "Summarize",
                schedule: "Every Monday at 09:00",
                tz: "Africa/Lagos",
                status: "active",
                nextFireAt: 0,
                model: { provider: "anthropic", id: "claude-opus-5-5" },
                runs: [],
              },
            ],
          }),
      },
    },
    Date.now,
  );
  const get = (path: string) =>
    new Request(`${origin}/app${path}${path.includes("?") ? "&" : "?"}team=TREADY`, {
      headers: { Cookie: owner.cookie },
    });

  const gallery = await readyMadePage(get("/schedules/new"), services);
  if (gallery instanceof Response) throw new Error("Expected tasks");
  const tasks = new Map(gallery.tasks?.map((task) => [task.id, task]));
  expect(tasks.get("standup")).toMatchObject({ ready: true, tools: [] });
  expect(tasks.get("project-update")).toMatchObject({ ready: true });
  expect(tasks.get("pull-requests")).toMatchObject({ ready: false });
  // Nobody can connect Gmail here yet, so its task isn't offered.
  expect(tasks.has("inbox")).toBe(false);
  expect(tasks.get("sales-pipeline")?.tools.map(({ preset }) => preset)).not.toContain("hubspot");

  await expect(newTaskPage(get("/x"), services, "project-update")).resolves.toMatchObject({
    tz: "Africa/Lagos",
    cost: 50_000,
    models: [{ spec: { provider: "anthropic", id: "claude-opus-5-5" }, cost: 80_000 }],
    connections: [{ id: "c_aaaaaaaa", personal: false }],
    channels: { names: [{ id: "CIN", name: "general", joined: true }] },
  });
  // The pulse works from either tool, and ticks every one of them the member has.
  await expect(newTaskPage(get("/x"), services, "weekly-pulse")).resolves.toMatchObject({
    preselected: [],
    connections: [],
  });
  list.mockResolvedValueOnce({
    role: "member",
    connections: (["stripe", "github", "github"] as const).map((preset, index) => ({
      ...linear,
      id: `c_pulse00${String(index)}`,
      status: "active" as const,
      preset,
    })),
    notSetUp: [],
  });
  await expect(newTaskPage(get("/x"), services, "weekly-pulse")).resolves.toMatchObject({
    preselected: ["c_pulse001", "c_pulse000"],
  });
  memberChannels = undefined;
  await expect(newTaskPage(get("/x"), services, "standup")).resolves.toMatchObject({
    channels: undefined,
  });
  memberChannels = ["CIN", "COUT"];
  await expect(newTaskPage(get("/x"), services, "own")).resolves.toMatchObject({
    connections: [{ id: "c_aaaaaaaa" }, { id: "c_cccccccc" }],
  });
  await expect(newTaskPage(get("/x"), services, "missing")).resolves.toMatchObject({
    notice: "That task isn’t available. Choose another one.",
  });
  directory.mockRejectedValueOnce(new Error("Slack is busy"));
  await expect(newTaskPage(get("/x"), services, "standup")).resolves.toMatchObject({
    channels: undefined,
    task: { id: "standup" },
  });

  const send = (fields: Record<string, string>, from = origin, connections = ["c_aaaaaaaa"]) => {
    const body = new URLSearchParams({
      team: "TREADY",
      prompt: " Summarize ",
      repeat: "weekdays",
      time: "09:00",
      to: "channel",
      channel: "CIN",
      ...fields,
    });
    for (const id of connections) body.append("connection", id);
    return newTaskAction(
      new Request(`${origin}/app/schedules/new/project-update`, {
        method: "POST",
        headers: { Cookie: owner.cookie, Origin: from },
        body,
      }),
      services,
    );
  };
  const saved = await send({}, origin, ["c_aaaaaaaa", "c_cccccccc"]);
  if (!(saved instanceof Response)) throw new Error("Expected a redirect");
  expect(saved.headers.get("Location")).toBe("/app/schedules?team=TREADY&added=abcdef");
  const task = { prompt: "Summarize", days: [1, 2, 3, 4, 5], time: "09:00" };
  expect(createSchedule).toHaveBeenLastCalledWith(
    expect.objectContaining({
      task: { ...task, channelId: "CIN", connectionIds: ["c_aaaaaaaa", "c_cccccccc"] },
    }),
  );
  await send({ to: "me", model: "anthropic:claude-opus-5-5" }, origin, []);
  expect(createSchedule).toHaveBeenLastCalledWith(
    expect.objectContaining({
      task: {
        ...task,
        channelId: undefined,
        connectionIds: [],
        model: "anthropic:claude-opus-5-5",
      },
    }),
  );
  await expect(schedulesPage(get("/schedules?added=abcdef"), services)).resolves.toMatchObject({
    added: { id: "abcdef", model: { provider: "anthropic", id: "claude-opus-5-5" } },
  });

  createSchedule.mockClear();
  for (const bad of [{ prompt: " " }, { repeat: "hourly" }, { time: "9" }, { to: "everyone" }])
    await expect(send(bad)).resolves.toHaveProperty("notice");
  expect(await send({}, "https://evil.test")).toMatchObject({ status: 403 });
  expect(createSchedule).not.toHaveBeenCalled();
  createSchedule.mockResolvedValueOnce({ notice: "Use `@carl` &amp; retry." });
  await expect(send({})).resolves.toEqual({ notice: "Use @carl & retry." });
});

it("keeps every ready-made prompt within the agent's limit and read-only", () => {
  expect(new Set(readyMadeTasks.map(({ id }) => id)).size).toBe(readyMadeTasks.length);
  for (const { prompt, tools, repeat, time } of readyMadeTasks) {
    expect(schedulePrompt.safeParse(prompt).success).toBe(true);
    expect(repeats.map(({ value }) => value)).toContain(repeat);
    expect(time).toMatch(/^\d{2}:\d{2}$/);
    // A task that only reads says so, because some connections can also make changes.
    if (tools.length) expect(prompt).toContain("Only read, don’t");
  }
});

it("loads Activity log for the signed-in workspace and omits rows for members", async () => {
  const owner = await signIn("WebAudit");
  mockSlackInstall("TAUDIT", () => HttpResponse.json({ ok: true }));
  const install = await startInstall(owner);
  await installCallback(install.cookie, install.state);
  const link = "https://example.slack.com/archives/C_AUDIT/p123456";
  const webhookActions: Extract<AuditRow["detail"], { kind: "schedule" }>["action"][] = [
    "webhook_created",
    "webhook_rotated",
    "webhook_removed",
  ];
  const audit = vi.fn<ConnectionsBinding["audit"]>().mockResolvedValue({
    role: "admin",
    rows: [
      {
        id: "approval",
        at: 1,
        actor: memberId.parse("UAUDITOR"),
        link,
        detail: {
          kind: "approval",
          decision: "approve",
          tool: "create_issue",
          channelId: "C_AUDIT",
        },
      },
      ...[
        { id: "c_linear", preset: "linear" as const },
        { id: "c_private1", preset: null },
      ].map((connection): AuditRow => ({
        id: connection.id,
        at: 1,
        actor: memberId.parse("UAUDITOR"),
        link: null,
        detail: {
          kind: "approval",
          decision: "reject",
          tool: "save_issue",
          channelId: "C_AUDIT",
          connection,
        },
      })),
      ...webhookActions.map((action): AuditRow => ({
        id: action,
        at: 2,
        actor: memberId.parse("UAUDITOR"),
        link: null,
        detail: { kind: "schedule", action, id: "abc234" },
      })),
      {
        id: "connection-change",
        at: 2,
        actor: memberId.parse("UAUDITOR"),
        link: null,
        detail: {
          kind: "connection",
          action: "changed",
          connection: { id: "mcp-123", preset: null },
        },
      },
      {
        id: "connection-reconnect",
        at: 2,
        actor: memberId.parse("UAUDITOR"),
        link: null,
        detail: {
          kind: "connection",
          action: "reconnected",
          connection: { id: "mcp-123", preset: null },
          reset: { tools: ["add_note", "add_row"], count: 3 },
        },
      },
      {
        id: "skill",
        at: 2,
        actor: memberId.parse("UAUDITOR"),
        link: null,
        detail: { kind: "skill", action: "approved", name: "weekly-report" },
      },
      {
        id: "settled",
        at: 3,
        actor: memberId.parse("UAUDITOR"),
        link: null,
        detail: { kind: "settled", amount: microUsd(240_000), spendKind: null },
      },
    ],
  });
  const directory = vi.fn<ConnectionsBinding["directory"]>().mockImplementation(({ kind }) =>
    Promise.resolve({
      names: [
        kind === "members" ? { id: "UAUDITOR", name: "Ada" } : { id: "C_AUDIT", name: "eng" },
      ],
      partial: false,
    }),
  );
  const binding = { ...dashboardBinding(), audit, directory };
  const context = new RouterContextProvider();
  context.set(servicesContext, () => webServices({ ...env, CARL_AGENT: binding }, Date.now));
  const url = `${origin}/app/activity-log?team=TAUDIT&type=all&memberId=UFORGED`;
  const request = new Request(url, { headers: { Cookie: owner.cookie } });

  const loaderData = await auditLoader({ request, context });
  if (loaderData instanceof Response) throw new Error("Expected activity log data");
  expect(loaderData).toMatchObject({
    team: "TAUDIT",
    filter: "all",
    rows: [
      { link, summary: "Ada approved create_issue in #eng." },
      { link: null, summary: "Ada rejected save_issue on Linear in #eng." },
      { link: null, summary: "Ada rejected save_issue on connection c_private1 in #eng." },
      { link: null, summary: "Ada created the webhook for scheduled task abc234." },
      { link: null, summary: "Ada rotated the webhook secret for scheduled task abc234." },
      { link: null, summary: "Ada removed the webhook for scheduled task abc234." },
      { link: null, summary: "Ada changed the sign-in app for the mcp-123 connection." },
      {
        link: null,
        summary:
          "A sign-in link Ada requested was used to reconnect the mcp-123 connection. Reset to Ask: add_note, add_row and 1 more.",
      },
      { link: null, summary: "Ada approved the workspace skill weekly-report." },
      { link: null, summary: "Ada spent $0.24 on a task." },
    ],
  });
  const stream = await renderToReadableStream(
    createElement(
      StaticRouter,
      { location: "/app/activity-log" },
      createElement(ActivityLog, { loaderData }),
    ),
  );
  expect(await new Response(stream).text()).toContain(
    "<td>Ada changed the sign-in app for the mcp-123 connection.</td>",
  );
  expect(audit).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "TAUDIT",
    orgId: owner.org,
    memberId: "UWebAudit",
    filter: "all",
  });
  audit.mockResolvedValueOnce({ role: "member" });
  directory.mockClear();
  await expect(auditLoader({ request, context })).resolves.toMatchObject({
    notice: "Only workspace admins can view the activity log.",
    rows: undefined,
  });
  expect(directory).not.toHaveBeenCalled();

  await expect(auditLoader({ request: new Request(url), context })).resolves.toMatchObject({
    status: 302,
  });

  // The CSV download: admins only, page by page, with spreadsheet formulas neutralized.
  const row = (id: string, actor: string) => ({
    id,
    at: Date.UTC(2026, 11, 31),
    actor: memberId.parse(actor),
    link: null,
    detail: { kind: "schedule" as const, action: "paused" as const, id: "abc234" },
  });
  const auditExport = vi
    .fn<ConnectionsBinding["auditExport"]>()
    .mockResolvedValueOnce({ role: "member" })
    .mockResolvedValueOnce({
      role: "admin",
      rows: [row("two", "UAUDITOR")],
      next: { at: 2, id: "two" },
    })
    .mockResolvedValueOnce({ role: "admin", rows: [row("one", "UOTHER")] });
  directory.mockImplementation(() =>
    Promise.resolve({ names: [{ id: "UAUDITOR", name: "=1+1" }], partial: false }),
  );
  context.set(servicesContext, () =>
    webServices({ ...env, CARL_AGENT: { ...binding, auditExport } }, Date.now),
  );
  const download = (range: string) =>
    auditCsvLoader({
      request: new Request(`${origin}/app/activity-log.csv?team=TAUDIT&type=all&${range}`, {
        headers: { Cookie: owner.cookie },
      }),
      context,
    });
  await expect(download("from=2026-12-31&to=2026-12-01")).resolves.toMatchObject({ status: 400 });
  const range = "from=2026-12-01&to=2026-12-31";
  await expect(download(range)).resolves.toMatchObject({ status: 403 });
  const file = await download(range);
  expect(file.headers.get("content-disposition")).toContain("carl-activity-2026-12-01");
  const lines = (await file.text()).trim().split("\r\n");
  expect(lines).toHaveLength(3);
  expect(lines[1]).toContain("'=1+1");
  expect(lines[1]).toContain("schedule.paused");
  expect(lines[2]).toContain("UOTHER");
  expect(auditExport).toHaveBeenLastCalledWith({
    workspaceId: "TAUDIT",
    orgId: owner.org,
    memberId: "UWebAudit",
    query: {
      filter: "all",
      from: Date.UTC(2026, 11, 1),
      to: Date.UTC(2027, 0, 1),
      before: { at: 2, id: "two" },
    },
  });
  expect(audit).toHaveBeenCalledTimes(2);
});
