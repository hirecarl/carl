import { openApiLimits, restCredential } from "@carl/core";
import type { Logger, RestCredential } from "@carl/core";
import { html } from "hono/html";
import { z } from "zod";
import { readBody } from "../request-body.js";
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

function ownForm(request: Request, type: string) {
  return (
    request.headers.get("sec-fetch-site") !== "cross-site" &&
    request.headers.get("content-type")?.split(";")[0] === type
  );
}

export async function readBearerKey(request: Request, token: string) {
  if (!ownForm(request, "application/x-www-form-urlencoded")) return;
  const body = await readLimitedText(request.body, 16_384);
  if (!body) return;
  const form = new URLSearchParams(body);
  if (form.get("token") !== token) return;
  return apiKey.safeParse(form.get("key")).data;
}

/** What the form shows again after a mistake, or from the connection it reconnects. */
interface ApiFormChoices {
  readonly type?: string;
  readonly name?: string;
  readonly askReads: boolean;
}

const credentialTypes = [
  ["bearer", "Bearer token"],
  ["header", "API key in a header"],
  ["query", "API key in a query parameter"],
  ["basic", "Username and password (basic auth)"],
] as const;

interface ApiFormOptions {
  readonly name: string;
  readonly url: string;
  /** Set when reconnecting: the operations stay unless a new document replaces them. */
  readonly imported: boolean;
  readonly chosen: ApiFormChoices;
  readonly problem?: string | undefined;
}

/** The setup form of a REST API. It names the one host that ever receives the credential. */
export function apiForm(token: string, { name, url, imported, chosen, problem }: ApiFormOptions) {
  const parsed = signedToken.safeParse(token);
  if (!parsed.success) return connectLinkExpired();
  return page(
    `Connect ${name}`,
    html`<form method="post" enctype="multipart/form-data">
      <input type="hidden" name="token" value="${parsed.data}" />
      ${problem ? html`<p>${problem}</p>` : ""}
      <p>
        Base URL: <code>${url}</code>. Carl sends the credential only to ${new URL(url).host}, and
        only for requests under this URL.
      </p>
      <label>
        How the API checks who is calling
        <select name="type">
          ${credentialTypes.map(
            ([type, label]) =>
              html`<option value="${type}" ${chosen.type === type ? "selected" : ""}>
                ${label}
              </option>`,
          )}
        </select>
      </label>
      <label>
        Header or query parameter name (API keys only)
        <input
          name="name"
          value="${chosen.name ?? ""}"
          maxlength="64"
          placeholder="X-API-Key"
          autocomplete="off"
        />
      </label>
      <label>
        Username (basic auth only)
        <input name="username" maxlength="512" autocomplete="off" />
      </label>
      <label>
        Token, key or password
        <input type="password" name="secret" maxlength="4096" autocomplete="off" />
      </label>
      <label>
        GET requests
        <select name="reads">
          <option value="run">Only read data: Carl runs them without asking</option>
          <option value="ask" ${chosen.askReads ? "selected" : ""}>
            Can change data, or not sure: Carl asks each time
          </option>
        </select>
      </label>
      <label>
        URL of an OpenAPI 3 document, JSON or YAML (optional)
        <input type="url" name="openapi_url" maxlength="2048" autocomplete="off" />
      </label>
      <label>
        Or upload the document (optional, up to 4 MiB)
        <input type="file" name="openapi_file" accept=".json,.yaml,.yml" />
      </label>
      <p>
        ${
          imported
            ? "Leave both empty to keep the operations Carl has now."
            : "Without a document, Carl can still send requests from what you ask for."
        }
      </p>
      <button type="submit">Connect</button>
    </form>`,
    problem ? 400 : 200,
  );
}

/** The part of a REST API's credential that is stored sealed. */
export const restSecret = z.object({ secret: z.string(), username: z.string().optional() });

export interface ApiFormInput {
  readonly credential: RestCredential;
  readonly secret: z.output<typeof restSecret>;
  readonly askReads: boolean;
  readonly document?: { readonly url: string } | { readonly text: string } | undefined;
}

const printable = z
  .string()
  .trim()
  .max(4_096)
  .regex(/^[\x20-\x7e]*$/);
const apiFields = z.object({
  type: z.string(),
  name: printable,
  username: printable,
  secret: printable,
  reads: z.enum(["run", "ask"]),
  openapi_url: z.union([z.literal(""), z.url().max(2_048)]),
});

/** What to fix, in Carl's words, with the choices to show again. */
interface ApiFormProblem {
  readonly problem: string;
  readonly chosen?: ApiFormChoices;
}

/** Reads the setup form. */
export async function readApiForm(
  request: Request,
  token: string,
): Promise<ApiFormInput | ApiFormProblem> {
  const invalid = { problem: "Check every field and try again." };
  if (!ownForm(request, "multipart/form-data")) return invalid;
  const body = await readBody(request, openApiLimits.bytes + 64 * 1024);
  if (!body)
    return { problem: "The OpenAPI document is larger than 4 MiB. Fill in every field again." };
  let form;
  try {
    const headers = { "content-type": request.headers.get("content-type") ?? "" };
    form = await new Response(body, { headers }).formData();
  } catch {
    return invalid;
  }
  if (form.get("token") !== token) return invalid;
  const parsed = apiFields.safeParse(Object.fromEntries(form));
  if (!parsed.success) return invalid;
  const { type, name, username, secret, reads, openapi_url: url } = parsed.data;
  const askReads = reads === "ask";
  const again = (problem: string) => ({ problem, chosen: { type, name, askReads } });
  const credential = restCredential.safeParse({ type, name });
  if (!credential.success)
    return again("Enter the name of the header or query parameter that takes the API key.");
  const basic = credential.data.type === "basic";
  // Some APIs take the key as the username with an empty password.
  if (basic ? !username || username.includes(":") : !secret)
    return again(basic ? "Enter a username without a colon." : "Enter a valid key.");
  if (credential.data.type === "bearer" && secret.includes(" "))
    return again("Enter the token alone, without the word Bearer.");
  const file = form.get("openapi_file");
  const text = file instanceof File && file.size ? await file.text() : undefined;
  if (text !== undefined && url)
    return again("Give the OpenAPI document as a URL or a file, not both.");
  const document = text !== undefined ? { text } : url ? { url } : undefined;
  return {
    credential: credential.data,
    secret: { secret, ...(basic && { username }) },
    askReads,
    ...(document && { document }),
  };
}
