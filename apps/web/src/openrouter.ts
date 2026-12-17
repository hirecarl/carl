import { encodeBase64Url, workspaceId } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { verification } from "@carl/db";
import { providerKeySavedNotice } from "@carl/slack";
import { and, eq, gte, lt, lte } from "drizzle-orm";
import { Hono } from "hono";
import { redirect } from "react-router";
import { z } from "zod";
import type { Caller, ConnectionsBinding } from "./connections-binding.js";
import { agentData, dashboardCaller, dashboardPost } from "./dashboard-session.js";
import type { WebEnv } from "./services.js";

export const openRouterPath = "/app/model/openrouter";
const origin = "https://openrouter.ai";
const method = "S256";
const statePrefix = "openrouter-pkce:";
const lifetimeMs = 10 * 60 * 1000;
const exchangeResponse = z.object({ key: z.string().min(1).max(512) });
const result = z.enum(["saved", "cancelled", "expired", "unavailable", "exchange", "save"]);
const notices: Record<z.infer<typeof result>, string> = {
  saved: providerKeySavedNotice,
  cancelled: "OpenRouter sign-in was cancelled.",
  expired: "Start OpenRouter sign-in again.",
  unavailable: "A workspace admin with key storage enabled can connect OpenRouter.",
  exchange: "Couldn't connect to OpenRouter. Try signing in again.",
  save: "Couldn't save the OpenRouter key. Try signing in again.",
};

export function openRouterNotice(request: Request) {
  const status = result.safeParse(new URL(request.url).searchParams.get("openrouter"));
  return status.success ? { notice: notices[status.data] } : undefined;
}

function modelReturn(team: WorkspaceId | undefined, status: z.infer<typeof result>) {
  const query = new URLSearchParams({ openrouter: status });
  if (team) query.set("team", team);
  return redirect(`/app/model?${query.toString()}`, 303);
}

function stateOwner(sessionId: string, caller: Caller) {
  return `${statePrefix}${JSON.stringify([sessionId, caller.orgId, caller.workspaceId, caller.memberId])}`;
}

async function canSave(binding: ConnectionsBinding, caller: Caller) {
  const settings = await agentData(() => binding.settings(caller));
  return (
    settings?.role === "admin" &&
    settings.modelKeys?.storage &&
    settings.modelKeys.providers.some(({ provider }) => provider === "openrouter")
  );
}

async function exchangeKey(code: string, verifier: string) {
  const response = await fetch(`${origin}/api/v1/auth/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: method }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return;
  const parsed = exchangeResponse.safeParse(await response.json());
  return parsed.success ? parsed.data.key : undefined;
}

export function openRouterRoutes(now: () => number) {
  const routes = new Hono<WebEnv>();

  routes.post("/start", async (context) => {
    const request = context.req.raw;
    const services = context.var.services();
    if (!dashboardPost(request, services)) return context.text("Invalid request origin", 403);
    const form = await agentData(() => request.formData());
    const team = workspaceId.safeParse(form?.get("team"));
    if (!team.success) return modelReturn(undefined, "unavailable");

    const scope = await dashboardCaller(request, services, team.data);
    if (scope instanceof Response) return scope;
    const { caller, session } = scope;
    const { connections, config, db } = services;
    if (!caller || !connections || !(await canSave(connections, caller))) {
      return modelReturn(team.data, "unavailable");
    }

    const nonce = crypto.randomUUID();
    const verifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const started = now();
    const stored = await agentData(() =>
      db.batch([
        db
          .delete(verification)
          .where(
            and(
              gte(verification.id, statePrefix),
              lt(verification.id, `${statePrefix}\uffff`),
              lte(verification.expiresAt, new Date(started)),
            ),
          ),
        db.insert(verification).values({
          id: `${statePrefix}${nonce}`,
          identifier: stateOwner(session.id, caller),
          value: verifier,
          expiresAt: new Date(started + lifetimeMs),
        }),
      ]),
    );
    if (!stored) return modelReturn(team.data, "unavailable");

    const callback = new URL(
      `${openRouterPath}/callback/${encodeURIComponent(team.data)}/${nonce}`,
      config.BETTER_AUTH_URL,
    );
    const authorization = new URL("/auth", origin);
    authorization.search = new URLSearchParams({
      callback_url: callback.href,
      code_challenge: encodeBase64Url(new Uint8Array(digest)),
      code_challenge_method: method,
    }).toString();
    return redirect(authorization.href, 303);
  });

  routes.get("/callback/:team/:nonce", async (context) => {
    const request = context.req.raw;
    const services = context.var.services();
    const { searchParams } = new URL(request.url);
    const team = workspaceId.safeParse(context.req.param("team"));
    const nonce = z.uuidv4().safeParse(context.req.param("nonce"));
    if (!team.success || !nonce.success) return modelReturn(team.data, "expired");

    const scope = await dashboardCaller(request, services, team.data);
    if (scope instanceof Response) return scope;
    const { caller, session } = scope;
    const { connections, db } = services;
    if (!caller || !connections) return modelReturn(team.data, "unavailable");

    // Claim the verifier before exchange so parallel callbacks cannot both use it.
    const claimed = await agentData(() =>
      db
        .delete(verification)
        .where(
          and(
            eq(verification.id, `${statePrefix}${nonce.data}`),
            eq(verification.identifier, stateOwner(session.id, caller)),
          ),
        )
        .returning({ verifier: verification.value, expiresAt: verification.expiresAt }),
    );
    const pending = claimed?.[0];
    if (!pending || pending.expiresAt.getTime() <= now()) return modelReturn(team.data, "expired");

    const code = searchParams.get("code");
    const error = searchParams.get("error");
    if (error === "access_denied" || (!error && !code)) return modelReturn(team.data, "cancelled");
    if (error || !code) return modelReturn(team.data, "exchange");
    if (!(await canSave(connections, caller))) return modelReturn(team.data, "unavailable");

    const key = await agentData(() => exchangeKey(code, pending.verifier));
    if (!key) return modelReturn(team.data, "exchange");
    const saved = await agentData(() =>
      connections.changeSettings({
        ...caller,
        action: { kind: "save-key", provider: "openrouter", key },
      }),
    );
    return modelReturn(team.data, saved?.keySaved ? "saved" : "save");
  });

  return routes;
}
