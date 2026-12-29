import {
  checkOutboundUrl,
  guardedMcpFetch,
  importOpenApi,
  mcpResultLimit,
  openApiLimits,
  truncateUtf8,
} from "@carl/core";
import type { McpToolResult, RestCredential, RestRequest } from "@carl/core";
import type { z } from "zod";
import { restSecret } from "./browser.js";
import type { ApiFormInput } from "./browser.js";
import { refused } from "./client.js";
import type { McpCrypto } from "./crypto.js";
import { readLimitedText, readTextStart } from "./http.js";
import type { McpConnection, McpStore } from "./store.js";

type Secret = z.output<typeof restSecret>;

const requestTimeout = 20_000;
/** An error response explains itself early. */
const errorLimit = 4 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);
const textual = /^(?:text\/|application\/(?:[\w.+-]*(?:json|xml|yaml|csv|javascript)|graphql)\b)/i;

/** The sealed credential opens only for the base URL it was entered for. */
const purpose = (row: McpConnection) => `rest-api/${row.url}`;

const basicPair = ({ username = "", secret }: Secret) => btoa(`${username}:${secret}`);

/** Adds the credential. Runs last, so nothing the model or the API sends can replace it. */
function signed(url: URL, headers: Headers, credential: RestCredential, value: Secret) {
  const target = new URL(url);
  const sent = new Headers(headers);
  switch (credential.type) {
    case "bearer":
      sent.set("authorization", `Bearer ${value.secret}`);
      break;
    case "basic":
      sent.set("authorization", `Basic ${basicPair(value)}`);
      break;
    case "header":
      sent.set(credential.name, value.secret);
      break;
    case "query":
      target.searchParams.set(credential.name, value.secret);
  }
  return { url: target, headers: sent };
}

/** Matches a value as it is, percent-encoded, or escaped in JSON. */
function anyEncoding(value: string) {
  return Array.from(value, (character) => {
    if (/[a-z0-9]/i.test(character)) return character;
    const code = character.charCodeAt(0).toString(16).padStart(2, "0");
    const hex = code.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
    const space = character === " " ? "|\\+" : "";
    return `(?:\\\\?\\x${code}|%${hex}|\\\\u00${hex}${space})`;
  }).join("");
}

/** The parts of a credential to keep out of results, longest first. */
function secretValues(value: Secret) {
  const { secret, username } = value;
  const values = username === undefined ? [secret] : [basicPair(value), secret];
  // Some APIs take the key as the username, with an empty or dummy password.
  if (username !== undefined && secret.length < 8) values.push(username);
  // Replacing a dummy password such as `x` would only garble the result.
  return values.filter(({ length }) => length >= 4).toSorted((a, b) => b.length - a.length);
}

/** Replaces the credential wherever the API repeats it. */
function withoutCredential(text: string, complete: boolean, value: Secret) {
  const values = secretValues(value);
  const clean = values.reduce(
    (result, secret) =>
      result.replace(new RegExp(anyEncoding(secret), "g"), "[Credential omitted]"),
    text,
  );
  // Where reading stopped, the end can hold part of a credential in its longest encoding.
  return complete ? clean : clean.slice(0, -6 * (values[0]?.length ?? 1));
}

/** Sends requests to connected REST APIs (ADR 0050). */
export class RestClient {
  private readonly documentFetch;

  constructor(
    private readonly store: McpStore,
    private readonly crypto: McpCrypto,
    private readonly allowPrivate: boolean,
  ) {
    this.documentFetch = guardedMcpFetch({ allowPrivate });
  }

  seal(row: McpConnection, secret: Secret) {
    return this.crypto.seal(row.workspace_id, row.id, purpose(row), JSON.stringify(secret));
  }

  private async secret(row: McpConnection) {
    const sealed = this.store.credential(row.id, "rest-api");
    if (sealed === undefined) return;
    const opened = await this.crypto.open(row.workspace_id, row.id, purpose(row), sealed);
    return restSecret.parse(JSON.parse(opened));
  }

  /** The tools of the form's OpenAPI document. Its URL is fetched without the credential. */
  async importDocument({ document, credential }: ApiFormInput) {
    if (!document) return;
    if ("text" in document) return importOpenApi(document.text, credential);
    const failed = {
      ok: false,
      error: "Carl couldn't read that document. Check that the URL is public, or upload the file.",
    } as const;
    try {
      const response = await this.documentFetch(document.url);
      if (!response.ok) {
        await response.body?.cancel();
        return failed;
      }
      const text = await readLimitedText(response.body, openApiLimits.bytes);
      return text === undefined ? failed : importOpenApi(text, credential);
    } catch {
      return failed;
    }
  }

  async call(row: McpConnection, request: RestRequest, timeout: number): Promise<McpToolResult> {
    const credential = row.api?.credential;
    const secret = await this.secret(row);
    if (!credential || !secret) return refused("needs_auth", "This connection has no credential.");
    const ms = Math.min(requestTimeout, timeout);
    if (ms <= 0) return refused("timeout", "The task ran out of time.");
    const signal = AbortSignal.timeout(ms);
    const reads = request.method === "GET";
    const { origin, pathname } = new URL(row.url);
    const root = `${pathname.replace(/\/+$/, "")}/`;
    let { url } = request;
    try {
      for (let hop = 0; ; hop++) {
        if (url.origin !== origin || !url.pathname.startsWith(root))
          return refused("redirected", "Carl didn't follow the API's redirect to another address.");
        checkOutboundUrl(url, { allowPrivate: this.allowPrivate });
        const { method, body = null } = request;
        const next = signed(url, request.headers, credential, secret);
        const response = await fetch(next.url, {
          method,
          body,
          headers: next.headers,
          redirect: "manual",
          cache: "no-store",
          signal,
        });
        const location = response.headers.get("location");
        if (!redirects.has(response.status) || !location)
          return await this.result(response, secret);
        await response.body?.cancel();
        if (!reads || hop >= 3)
          return refused(
            "redirected",
            "The API answered with a redirect that Carl doesn't follow, so nothing confirms the request worked.",
          );
        url = new URL(location, url);
      }
    } catch {
      // The error can quote the address, which may carry the key.
      return refused(
        "upstream",
        reads
          ? "Carl couldn't reach the API, or it didn't answer in time."
          : "The API didn't answer, so Carl doesn't know whether the request ran. Don't retry it; tell the member to check.",
      );
    }
  }

  private async result(response: Response, secret: Secret): Promise<McpToolResult> {
    const { status, ok, body, headers } = response;
    if (status === 401) {
      await body?.cancel();
      return refused("needs_auth", "The API rejected the credential.");
    }
    const type = headers.get("content-type");
    let text = "";
    if (body && type !== null && !textual.test(type)) {
      await body.cancel();
      text = "[Non-text content omitted]";
    } else if (body) {
      const limit = ok ? mcpResultLimit : errorLimit;
      // Read past the limit, so a credential that crosses it is still recognized.
      const { text: start, complete } = await readTextStart(body, limit + 64 * 1024);
      text = truncateUtf8(withoutCredential(start, complete, secret), limit);
    }
    if (ok) return { ok: true, text: text || `HTTP ${String(status)} with no content.` };
    // An untrusted result, not a refusal: the text is the API's.
    return { ok: true, text: `The API answered with an error, HTTP ${String(status)}.\n${text}` };
  }
}
