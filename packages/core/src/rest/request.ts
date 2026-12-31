import { z } from "zod";
import { ValidationError } from "../errors.js";
import type { McpArguments } from "../mcp/contracts.js";
import { searchWords } from "../mcp/tool-search.js";

/**
 * Builds one HTTP request to a connected REST API from the model's arguments (ADR 0050). Every
 * refusal here is Carl's own text: it never quotes an argument, the API's document or a credential.
 */

const headerToken = /^[!#$%&'*+.^_`|~\w-]{1,64}$/;
/** Headers that carry the credential, choose the host, frame the message or change the method. */
const reservedHeader =
  /^(?:authorization|cookie|host|connection|content-.*|transfer-encoding|te|trailer|upgrade|expect|keep-alive|forwarded|via|origin|referer|x-forwarded.*|x-real-ip|x-original.*|x-rewrite.*|x-http-method.*|x-method.*|(?:proxy|cf|sec)-.*)$/i;
/** Query and form fields that some frameworks read as a different HTTP method. */
const methodField = /^(?:_method|x-http-method(?:-override)?)$/;

const credentialHeader = z
  .string()
  .regex(headerToken)
  .refine((name) => name.toLowerCase() === "authorization" || !reservedHeader.test(name));

/** How a connection signs its requests. The secret itself is stored sealed, apart from this. */
export const restCredential = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bearer") }),
  z.object({ type: z.literal("header"), name: credentialHeader }),
  z.object({ type: z.literal("query"), name: z.string().regex(/^[\w.-]{1,64}$/) }),
  z.object({ type: z.literal("basic") }),
]);
export type RestCredential = z.output<typeof restCredential>;

const parameter = z.object({
  in: z.enum(["path", "query", "header"]),
  name: z.string(),
  /** An array is sent as one comma-separated value. */
  joined: z.literal(true).optional(),
});
const operation = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().startsWith("/"),
  /** Where each argument goes, by argument name. */
  params: z.record(z.string(), parameter),
  /** `wrapped`: the body is the `body` argument. Otherwise it is every argument not in `params`. */
  body: z.object({ format: z.enum(["json", "form"]), wrapped: z.boolean() }).optional(),
});
export type RestOperation = z.output<typeof operation>;
const target = z.union([operation, z.object({ generic: z.enum(["read", "send"]) })]);
/** What a REST tool does: one operation of an OpenAPI document, or any request under the base URL. */
export type RestTarget = z.output<typeof target>;

/** A stored tool's target, from the annotations Carl wrote for it. */
export function restTarget(annotations: string): RestTarget | undefined {
  try {
    return z.object({ rest: target }).safeParse(JSON.parse(annotations)).data?.rest;
  } catch {
    return;
  }
}

/** A tool as the workspace stores it. */
export interface RestToolRow {
  readonly name: string;
  readonly description: string;
  readonly input_schema: string;
  readonly annotations: string;
}

const pathArgument = { type: "string", description: "Starts with /, such as /customers/123" };
const objectArgument = { type: "object" };

/** The two tools of a connection without an OpenAPI document. */
export function genericRestTools(base: string): RestToolRow[] {
  const row = (name: string, description: string, generic: "read" | "send", input: object) => ({
    name,
    description: `${description} path is relative to ${base}`,
    input_schema: JSON.stringify({ type: "object", ...input, additionalProperties: false }),
    annotations: JSON.stringify({
      readOnlyHint: generic === "read",
      // It can delete, so it always asks: an admin can't allow it.
      destructiveHint: generic === "send",
      rest: { generic },
    }),
  });
  const shared = { path: pathArgument, query: objectArgument, headers: objectArgument };
  return [
    row("get_request", "Read data from this API with a GET request.", "read", {
      properties: shared,
      required: ["path"],
    }),
    row("send_request", "Create, update or delete data in this API.", "send", {
      properties: {
        method: { type: "string", enum: ["POST", "PUT", "PATCH", "DELETE"] },
        ...shared,
        body: { description: "The JSON body" },
        form: { type: "boolean", description: "Send body as form fields" },
      },
      required: ["method", "path"],
    }),
  ];
}

const changeWords = new Set(
  (
    "activate add approve archive assign ban cancel clear confirm create deactivate delete " +
    "destroy disable edit enable execute import insert invite kill lock logout merge modify move " +
    "publish purge reboot refund regenerate reject remove rename reset restart restore revoke " +
    "rotate run save send set shutdown start stop submit subscribe terminate trigger unassign " +
    "unlock unpublish unsubscribe update upsert write"
  ).split(" "),
);

/** Whether a name or path reads like a change, such as `/users/1/deactivate` or `sendInvoice`. */
export function namesChange(text: string) {
  return searchWords(text).some((word) => changeWords.has(word));
}

/**
 * Whether these arguments make a GET look like a change: a changing word in the path, or a query
 * value that is one, such as `action=delete`. Free text such as a search phrase doesn't count.
 */
export function argumentsNameChange(target: RestTarget, args: McpArguments) {
  const single = (value: unknown) =>
    typeof value === "string" && /^[\w./:-]{1,64}$/.test(value) && namesChange(value);
  if (!("generic" in target))
    return Object.entries(args).some(
      ([name, value]) => target.params[name]?.in !== "header" && single(value),
    );
  const [path = "", query = ""] = (typeof args.path === "string" ? args.path : "").split("?");
  const values = isRecord(args.query) ? Object.values(args.query) : [];
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    decoded = path;
  }
  return namesChange(decoded) || [...values, ...new URLSearchParams(query).values()].some(single);
}

export interface RestRequest {
  readonly method: string;
  /** Without the credential, whichever way the connection sends it. */
  readonly url: URL;
  readonly headers: Headers;
  readonly body: string | undefined;
}

/** What a member approves: the method and address, without the scheme, so Slack makes no link. */
export function requestLine({ method, url }: RestRequest) {
  return `${method} ${url.host}${url.pathname}`;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Pair = [name: string, value: string];

/** Query or form fields: arrays repeat the name, objects use brackets. */
function fields(name: string, value: unknown, depth = 0): Pair[] {
  if (value === null || value === undefined) return [];
  if (depth > 5) throw new ValidationError("An argument is nested too deeply.");
  if (Array.isArray(value)) return value.flatMap((item) => fields(name, item, depth + 1));
  if (isRecord(value))
    return Object.entries(value).flatMap(([key, item]) =>
      fields(`${name}[${key}]`, item, depth + 1),
    );
  return [[name, scalar(value)]];
}

function scalar(value: unknown) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new ValidationError(
    "A path, query or header argument must be text, a number or a boolean.",
  );
}

/** Whether a path has a `.` or `..` segment in any encoding, which could leave the base URL. */
function escapes(path: string) {
  let text = path;
  for (let pass = 0; ; pass++) {
    // `;` starts path parameters that some servers drop, so `..;` is `..` to them.
    if (text.split(/[/\\]/).some((segment) => /^\.\.?$/.test(segment.split(";")[0] ?? "")))
      return true;
    let decoded;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      return pass === 0;
    }
    if (decoded === text) return false;
    if (pass >= 4) return true;
    text = decoded;
  }
}

function checkedPath(path: string) {
  if (!path.startsWith("/") || path.startsWith("//"))
    throw new ValidationError(
      "Give a path that starts with one /, relative to the API's base URL.",
    );
  if (path.length > 2_000 || /[^\x21-\x7e]|[\\#]/.test(path) || escapes(path))
    throw new ValidationError(
      "Carl refused the path: it is too long, has characters that must be percent-encoded, or has . or .. segments.",
    );
  return path;
}

function checkFields(pairs: readonly Pair[], credential?: RestCredential) {
  for (const [name] of pairs) {
    // Some servers read `key[]` as `key`.
    const bare = (name.split("[")[0] ?? "").trim().toLowerCase();
    if (methodField.test(bare))
      throw new ValidationError("Carl refused a field that overrides the HTTP method.");
    if (credential?.type === "query" && bare === credential.name.toLowerCase())
      throw new ValidationError("Carl adds the API's credential itself. Leave it out.");
  }
}

function checkedHeaders(pairs: readonly Pair[], credential: RestCredential) {
  const headers = new Headers({ accept: "application/json, */*;q=0.5", "user-agent": "Carl" });
  for (const [name, value] of pairs) {
    if (
      !headerToken.test(name) ||
      reservedHeader.test(name) ||
      (credential.type === "header" && name.toLowerCase() === credential.name.toLowerCase())
    )
      throw new ValidationError("Carl refused a header that it sets itself or never sends.");
    if (value.length > 4_096 || !/^[\t\x20-\x7e]*$/.test(value))
      throw new ValidationError("A header value has characters Carl can't send.");
    headers.set(name, value);
  }
  return headers;
}

/** Whether an OpenAPI parameter is one the model may fill in. */
export function isSendableParameter(
  place: "query" | "header",
  name: string,
  credential: RestCredential,
) {
  try {
    if (place === "header") checkedHeaders([[name, ""]], credential);
    else checkFields([[name, ""]], credential);
    return !/^accept$/i.test(name);
  } catch {
    return false;
  }
}

interface Parts {
  readonly method: string;
  readonly path: string;
  readonly query: readonly Pair[];
  readonly headers: readonly Pair[];
  readonly body?: { readonly value: unknown; readonly format: "json" | "form" } | undefined;
}

function genericParts(kind: "read" | "send", args: McpArguments): Parts {
  const [path = "", ...rest] = (typeof args.path === "string" ? args.path : "").split("?");
  const named = (value: unknown) =>
    isRecord(value) ? Object.entries(value).flatMap(([key, item]) => fields(key, item)) : [];
  return {
    method: kind === "read" ? "GET" : scalar(args.method),
    path,
    query: [...new URLSearchParams(rest.join("?")), ...named(args.query)],
    headers: named(args.headers),
    ...(kind === "send" &&
      args.body !== undefined && {
        body: { value: args.body, format: args.form === true ? "form" : "json" },
      }),
  };
}

function operationParts({ method, path, params, body }: RestOperation, args: McpArguments): Parts {
  const query: Pair[] = [];
  const headers: Pair[] = [];
  const values = new Map<string, string>();
  for (const [argument, { in: place, name, joined }] of Object.entries(params)) {
    const value = args[argument];
    if (value === undefined || value === null) continue;
    const flat = Array.isArray(value) && (joined ?? place !== "query");
    const sent = flat ? value.map(scalar).join(",") : value;
    if (place === "path") values.set(name, scalar(sent));
    else (place === "query" ? query : headers).push(...fields(name, sent));
  }
  const filled = path.replace(/\{([^{}]*)\}/g, (_match, name: string) => {
    const value = values.get(name);
    if (!value || escapes(encodeURIComponent(value)))
      throw new ValidationError(
        "Carl refused a path argument that is empty or has . or .. segments.",
      );
    return encodeURIComponent(value);
  });
  const rest = Object.fromEntries(
    Object.entries(args).filter(([key]) => !Object.hasOwn(params, key)),
  );
  const value = body?.wrapped ? args.body : Object.keys(rest).length ? rest : undefined;
  return {
    method,
    path: filled,
    query,
    headers,
    ...(body && value !== undefined && { body: { value, format: body.format } }),
  };
}

function encodedBody({ value, format }: NonNullable<Parts["body"]>) {
  if (format === "json") return JSON.stringify(value);
  if (!isRecord(value)) throw new ValidationError("A form body must be an object of fields.");
  const pairs = Object.entries(value).flatMap(([key, item]) => fields(key, item));
  checkFields(pairs);
  return encoded(pairs);
}

function encoded(pairs: readonly Pair[]) {
  return new URLSearchParams([...pairs]).toString();
}

/** The request for these arguments, always under `base`. Throws a `ValidationError` otherwise. */
export function restRequest(
  base: string,
  target: RestTarget,
  args: McpArguments,
  credential: RestCredential,
): RestRequest {
  const parts =
    "generic" in target ? genericParts(target.generic, args) : operationParts(target, args);
  const root = new URL(base);
  const prefix = root.pathname.replace(/\/+$/, "");
  const url = URL.parse(root.origin + prefix + checkedPath(parts.path));
  if (url?.origin !== root.origin || !url.pathname.startsWith(`${prefix}/`))
    throw new ValidationError("Carl refused a path outside the API's base URL.");
  checkFields(parts.query, credential);
  url.search = encoded(parts.query);
  const headers = checkedHeaders(parts.headers, credential);
  if (parts.body)
    headers.set(
      "content-type",
      parts.body.format === "json" ? "application/json" : "application/x-www-form-urlencoded",
    );
  return {
    method: parts.method,
    url,
    headers,
    body: parts.body && encodedBody(parts.body),
  };
}
