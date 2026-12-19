import type { Logger } from "@carl/core";
import { html } from "hono/html";
import { z } from "zod";
import { page as setupPage } from "../setup.js";
import { readLimitedText } from "./http.js";

const apiKey = z
  .string()
  .trim()
  .min(1)
  .max(4_096)
  .regex(/^[\x21-\x7e]+$/);
const signedToken = z.string().regex(/^[\w-]{1,512}\.[\w-]{43}$/);

async function page(title: string, body: ReturnType<typeof html>, status = 200) {
  return new Response(await setupPage(title, html`<section class="card">${body}</section>`), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

function reference(reason?: string) {
  return reason && /^[a-z0-9_.:/-]{1,64}$/i.test(reason)
    ? html`<p><small>Reference: ${reason}</small></p>`
    : "";
}

export const connectLinkExpired = (reason?: string) =>
  page(
    "Connection link expired",
    html`<p>Ask Carl for a new link in Slack.</p>
      ${reference(reason)}`,
    400,
  );

export function callbackRejected(logger: Logger, reason: string, connectionId?: string) {
  logger.warn("mcp.callback.rejected", { connectionId, reason });
  return connectLinkExpired(reason);
}
/** A preset this deployment can't sign in to: its vendor's OAuth client isn't configured. */
export const notSetUpPage = (reason: string) =>
  page("Not set up on this deployment", html`<p>${reason}</p>`, 400);
export const connectedPage = () =>
  page("Connected", html`<p>Return to Slack for the tool list.</p>`);
export const failedPage = (
  help = "Return to Slack and ask Carl for a new connection link.",
  reason?: string,
) =>
  page(
    "Connection failed",
    html`<p>${help}</p>
      ${reference(reason)}`,
    400,
  );

interface KeyPreset {
  readonly name: string;
  readonly key?: { readonly label: string; readonly help: string };
}

/** The key form for a bearer preset. Its text comes from the preset definition, never a server. */
export function bearerForm(token: string, preset: KeyPreset, invalid = false) {
  const parsed = signedToken.safeParse(token);
  if (!parsed.success) return connectLinkExpired();
  const { label, help } = preset.key ?? { label: `${preset.name} API key`, help: "" };
  return page(
    `Connect ${preset.name}`,
    html`<form method="post">
      <input type="hidden" name="token" value="${parsed.data}" />
      ${invalid ? html`<p>Enter a valid key.</p>` : ""} ${help ? html`<p>${help}</p>` : ""}
      <label>
        ${label}
        <input type="password" name="key" required maxlength="4096" autocomplete="off" />
      </label>
      <button type="submit">Connect</button>
    </form>`,
    invalid ? 400 : 200,
  );
}

export async function readBearerKey(request: Request, token: string) {
  if (
    request.headers.get("sec-fetch-site") === "cross-site" ||
    request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
  )
    return;
  const body = await readLimitedText(request.body, 16_384);
  if (!body) return;
  const form = new URLSearchParams(body);
  if (form.get("token") !== token) return;
  return apiKey.safeParse(form.get("key")).data;
}
