import {
  createCreditCheckout,
  createPlanCheckout,
  createPlanPortal,
  detachCard,
  ensureStripeCustomer,
  isBlockedCheckoutCountry,
  isTrustedEdge,
  planStatus,
  requestCountry,
  withTrustedVisitorIp,
} from "@carl/billing";
import { CREDIT_PACKS, isValidTopUp } from "@carl/config";
import { ConfigError, microUsd } from "@carl/core";
import type { OrgId } from "@carl/core";
import { Hono } from "hono";
import type { Context } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { analyticsSources } from "./analytics.js";
import { parseBillingCountry } from "./billing-country.js";
import { authForm } from "./auth-form.js";
import { billingLocation, legacyBillingLocation } from "./billing-location.js";
import { proxyFeedback } from "./feedback.js";
import { githubRoutes } from "./github.js";
import { logRequestError } from "./log.js";
import { openRouterPath, openRouterRoutes } from "./openrouter.js";
import { slackRoutes } from "./slack.js";
import type { WebEnv, planWebhook, stripeWebhook, webServices } from "./services.js";

type Bindings = Parameters<typeof webServices>[0];
type Services = ReturnType<typeof webServices>;

interface Dependencies {
  readonly services: (env: Bindings, now: () => number) => Services;
  readonly webhook: typeof stripeWebhook;
  readonly planWebhook: typeof planWebhook;
  readonly now: () => number;
  readonly fallback: (
    request: Request,
    services: () => Services,
    nonce: string,
    env: Bindings,
  ) => Response | Promise<Response>;
}

const packField = z.string().regex(/^[1-9]\d{6,9}$/);
const dollarField = z.string().regex(/^[1-9]\d{0,3}$/);

/** A preset pack posts `pack` in micro-USD; the custom field posts `amount` in whole dollars. */
function requestedAmount(fields: FormData) {
  const packs = fields.getAll("pack");
  const dollars = fields.getAll("amount");
  if (packs.length + dollars.length !== 1) return undefined;
  const pack = packField.safeParse(packs[0]);
  const custom = dollarField.safeParse(dollars[0]);
  const preset = pack.success ? microUsd(BigInt(pack.data)) : undefined;
  const value =
    preset !== undefined
      ? CREDIT_PACKS.includes(preset)
        ? preset
        : undefined
      : custom.success
        ? microUsd(BigInt(custom.data) * 1_000_000n)
        : undefined;
  return value !== undefined && isValidTopUp(value) ? value : undefined;
}

/** Signed-in, same-origin, form-encoded billing changes for the active organization. */
async function billingForm(context: Context<WebEnv>, invalid: string) {
  const { auth, config } = context.var.services();
  const session = await auth.session(context.req.raw.headers);
  if (!session) return context.redirect("/", 303);
  const { org } = session;
  if (!org) return context.redirect("/app/billing?error=not-allowed", 303);
  if (context.req.header("Origin") !== config.BETTER_AUTH_URL) {
    return context.text("Invalid request origin", 403);
  }
  if (context.req.header("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
    return context.text(invalid, 400);
  }
  return { session: { ...session, org }, fields: await context.req.raw.formData() };
}

/** Like `billingForm`, for changes only organization owners and admins may make. */
async function adminForm(context: Context<WebEnv>, invalid: string, anchor: string) {
  const form = await billingForm(context, invalid);
  if (form instanceof Response) return form;
  if (!form.session.org.canInstall)
    return context.redirect(billingLocation(form.fields, { error: "not-allowed" }, anchor), 303);
  return form;
}

/** The arguments of a Checkout for the organization, with the visitor's verified country. */
async function stripeBilling(
  context: Context<WebEnv>,
  session: { readonly email: string; readonly org: { readonly id: OrgId } },
  now: () => number,
  billingCountry: string,
  form: FormData,
  account: "credits" | "plan" = "credits",
) {
  const { db, stripe, planStripe, config } = context.var.services();
  const client = account === "plan" ? planStripe() : stripe();
  const orgId = session.org.id;
  const origin = config.BETTER_AUTH_URL;
  const ipCountry = requestCountry(context.req.raw, config.EDGE_SHARED_SECRET);
  // A known blocked country is refused (and logged) before any Stripe customer exists for it.
  const refused = isBlockedCheckoutCountry(ipCountry) || isBlockedCheckoutCountry(billingCountry);
  const customerId = refused
    ? ""
    : await ensureStripeCustomer(client, db, orgId, session.email, account);
  return {
    /** The arguments of a Checkout: where Stripe returns the visitor, and where they came from. */
    checkout: <Fields extends object>(param: "checkout" | "plan", fields: Fields) =>
      [
        client,
        db,
        {
          orgId,
          customerId,
          successUrl:
            origin +
            billingLocation(form, { [param]: "success" }, param === "plan" ? "plan" : "credits"),
          cancelUrl:
            origin +
            billingLocation(form, { [param]: "cancelled" }, param === "plan" ? "plan" : "credits"),
          ipCountry,
          billingCountry,
          ...fields,
        },
        now,
      ] as const,
  };
}

/** Sends the visitor to Stripe, remembering their analytics client for the webhook's purchase. */
async function toCheckout(context: Context<WebEnv>, orgId: OrgId, url: string) {
  await context.var.services().analytics.rememberClient(orgId, context.req.raw.headers);
  return context.redirect(url, 303);
}

export function createWebApp(deps: Dependencies) {
  const app = new Hono<WebEnv>();

  app.all("/_fb/*", (context) => {
    const request = withTrustedVisitorIp(context.req.raw, context.env.EDGE_SHARED_SECRET);
    return proxyFeedback(request, context.env.FB_ORIGIN, request.headers.get("cf-connecting-ip"));
  });

  app.use(async (context, next) => {
    let services: Services | undefined;
    context.set("services", () => (services ??= deps.services(context.env, deps.now)));
    const nonce = crypto.randomUUID();
    const host = new URL(context.req.url).hostname;
    const rum =
      host === "hirecarl.com" ||
      host === "app.hirecarl.com" ||
      isTrustedEdge(context.req.raw, context.env.EDGE_SHARED_SECRET) ||
      Boolean(context.env.CF_WEB_ANALYTICS_TOKEN);
    // Google Analytics, only when hosted config sets a measurement ID.
    const ga = analyticsSources(context.env);
    const protect = secureHeaders({
      referrerPolicy: context.req.path.startsWith(`${openRouterPath}/`)
        ? "no-referrer"
        : "same-origin",
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          `'nonce-${nonce}'`,
          ...(rum ? ["https://static.cloudflareinsights.com"] : []),
          ...ga.script,
        ],
        // The public site's fonts (Fontshare and Google Fonts) and its live GitHub numbers.
        styleSrc: ["'self'", "https://api.fontshare.com", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://cdn.fontshare.com", "https://fonts.gstatic.com"],
        connectSrc: [
          "'self'",
          "https://api.github.com",
          ...(rum ? ["https://cloudflareinsights.com"] : []),
          ...ga.connect,
        ],
        // The public site's stylesheet draws its checkmarks with data: SVG images.
        imgSrc: ["'self'", "data:", ...ga.img],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
      },
    });
    context.set("nonce", nonce);
    await protect(context, next);
    context.header("Cache-Control", "no-store");
  });

  app.get("/healthz", (context) => context.text("OK"));
  app.all("/api/auth/*", (context) => {
    const { auth, config } = context.var.services();
    return auth.handle(withTrustedVisitorIp(context.req.raw, config.EDGE_SHARED_SECRET));
  });
  app.post("/webhooks/stripe", (context) => deps.webhook(context.req.raw, context.env));
  // The plan's own Stripe account, when it has one.
  app.post("/webhooks/stripe-plan", (context) => deps.planWebhook(context.req.raw, context.env));

  app.get("/app", (context, next) => {
    const location = legacyBillingLocation(new URL(context.req.url));
    return location ? context.redirect(location) : next();
  });
  app.post("/app/sign-out", (context) =>
    authForm(context.req.raw, context.var.services(), "signOut"),
  );

  app.post("/billing/checkout", async (context) => {
    const form = await billingForm(context, "Invalid checkout form");
    if (form instanceof Response) return form;
    const { session, fields } = form;
    const pack = requestedAmount(fields);
    if (pack === undefined)
      return context.redirect(billingLocation(fields, { error: "amount" }, "credits"), 303);

    const billingCountry = parseBillingCountry(fields);
    if (!billingCountry) return context.text("Invalid billing country", 400);
    const { checkout } = await stripeBilling(context, session, deps.now, billingCountry, fields);
    const result = await createCreditCheckout(
      ...checkout("checkout", {
        pack,
        saveCard: session.org.canInstall,
        onAuditError: logRequestError,
      }),
    );
    if (result.kind === "blocked")
      return context.redirect(billingLocation(fields, { error: "region" }, "credits"), 303);
    return toCheckout(context, session.org.id, result.url);
  });

  // The $39 plan: a subscription Checkout. Only owners and admins commit the workspace to it.
  app.post("/billing/plan/checkout", async (context) => {
    const form = await adminForm(context, "Invalid plan form", "plan");
    if (form instanceof Response) return form;
    const { session, fields } = form;
    const priceId = context.var.services().config.STRIPE_PLAN_PRICE_ID;
    if (!priceId)
      return context.redirect(billingLocation(fields, { error: "plan-unavailable" }, "plan"), 303);
    const billingCountry = parseBillingCountry(fields);
    if (!billingCountry) return context.text("Invalid billing country", 400);
    const { checkout } = await stripeBilling(
      context,
      session,
      deps.now,
      billingCountry,
      fields,
      "plan",
    );
    const result = await createPlanCheckout(...checkout("plan", { priceId }));
    if (result.kind === "blocked")
      return context.redirect(billingLocation(fields, { error: "region" }, "plan"), 303);
    if (result.kind === "already_active")
      return context.redirect(billingLocation(fields, { error: "plan-active" }, "plan"), 303);
    return toCheckout(context, session.org.id, result.url);
  });

  // Stripe's hosted page to update the card or cancel. A cancelled plan works to period end.
  app.post("/billing/plan/portal", async (context) => {
    const form = await adminForm(context, "Invalid plan form", "plan");
    if (form instanceof Response) return form;
    const { db, planStripe, config } = context.var.services();
    // Only an org that has had a plan has anything to manage, and its customer exists.
    if ((await planStatus(db, form.session.org.id)).state === "none") {
      return context.redirect(billingLocation(form.fields, undefined, "plan"), 303);
    }
    const client = planStripe();
    const customerId = await ensureStripeCustomer(
      client,
      db,
      form.session.org.id,
      form.session.email,
      "plan",
    );
    const url = await createPlanPortal(
      client,
      customerId,
      config.BETTER_AUTH_URL + billingLocation(form.fields, undefined, "plan"),
      config.STRIPE_PLAN_PORTAL_CONFIG_ID,
    );
    return context.redirect(url, 303);
  });

  // Enabling is consent to unattended charges, so only organization owners and admins may.
  app.post("/billing/auto-top-up", async (context) => {
    const form = await adminForm(context, "Invalid auto top-up form", "auto-top-up");
    if (form instanceof Response) return form;
    const { session, fields } = form;
    const text = (name: string) => {
      const value = fields.get(name);
      return typeof value === "string" ? value : undefined;
    };
    const { autoTopUps, charger, config } = context.var.services();
    const orgId = session.org.id;
    const ipCountry = requestCountry(context.req.raw, config.EDGE_SHARED_SECRET);
    const result = await autoTopUps.save(
      orgId,
      {
        enabled: text("enabled") ?? "",
        threshold: text("threshold"),
        amount: text("amount"),
        monthlyCap: text("monthlyCap"),
      },
      { by: session.userId, ipCountry },
      deps.now(),
    );
    if (result.kind === "no_card")
      return context.redirect(
        billingLocation(fields, { error: "auto-top-up-card" }, "auto-top-up"),
        303,
      );
    if (result.kind === "blocked_region") {
      return context.redirect(billingLocation(fields, { error: "region" }, "auto-top-up"), 303);
    }
    if (result.kind === "invalid")
      return context.redirect(
        billingLocation(fields, { error: "auto-top-up-invalid" }, "auto-top-up"),
        303,
      );
    if (result.view.enabled) {
      // A balance already below the new threshold is topped up now, not at the next sweep.
      const topUp = charger().consider(orgId).catch(logRequestError);
      try {
        context.executionCtx.waitUntil(topUp);
      } catch {
        await topUp;
      }
    }
    return context.redirect(billingLocation(fields, { autotopup: "saved" }, "auto-top-up"), 303);
  });

  // Forgets the saved card so nothing can be charged without a new Checkout.
  app.post("/billing/card/remove", async (context) => {
    const form = await adminForm(context, "Invalid card form", "auto-top-up");
    if (form instanceof Response) return form;
    const { session, fields } = form;
    const { autoTopUps, stripe } = context.var.services();
    // Detach in Stripe first: if that fails the saved card stays and the user can retry.
    const saved = await autoTopUps.card(session.org.id);
    if (saved) await detachCard(stripe(), saved.paymentMethodId);
    await autoTopUps.removeCard(session.org.id, deps.now());
    return context.redirect(
      billingLocation(fields, { autotopup: "card-removed" }, "auto-top-up"),
      303,
    );
  });

  app.route("/slack", slackRoutes(deps.now));
  app.route("/github", githubRoutes(deps.now));
  app.route(openRouterPath, openRouterRoutes(deps.now));
  app.all("*", (context) =>
    deps.fallback(context.req.raw, context.var.services, context.var.nonce, context.env),
  );
  app.onError((error, context) => {
    logRequestError(error);
    if (error instanceof ConfigError) {
      const message = context.req.path.startsWith("/webhooks/stripe")
        ? "Webhook configuration is unavailable"
        : "Web configuration is unavailable";
      return context.text(message, 503);
    }
    return context.text("Internal server error", 500);
  });

  return app;
}
