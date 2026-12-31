import { parse as parseYaml } from "yaml";
import { truncateUtf8 } from "../mcp/contracts.js";
import { isRecord, isSendableParameter, namesChange } from "./request.js";
import type { RestCredential, RestOperation, RestToolRow } from "./request.js";

/**
 * Turns an OpenAPI 3.x document into tools (ADR 0050). The document is untrusted text: it can name
 * operations and describe their input, but it never chooses the host, the credential or a policy.
 */

type Schema = Readonly<Record<string, unknown>>;

export const openApiLimits = {
  /** The most of a document Carl reads. */
  bytes: 4 * 1024 * 1024,
  /** YAML costs much more to parse than JSON. */
  yamlBytes: 1024 * 1024,
  /** Tools per connection, as for MCP servers. */
  operations: 500,
  /** Nested schemas and references followed inside one operation's input. */
  depth: 12,
  /** Schemas read for one operation, which bounds references that fan out. */
  schemas: 2_000,
  /** One tool's stored input schema, as for MCP tools. */
  schemaBytes: 32 * 1024,
  /** All stored input schemas of one connection. */
  totalSchemaBytes: 4 * 1024 * 1024,
} as const;

export type OpenApiImport =
  | {
      readonly ok: true;
      readonly tools: readonly RestToolRow[];
      /** Operations in the document that Carl left out. */
      readonly skipped: number;
    }
  | { readonly ok: false; readonly error: string };

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).byteLength;
const failed = (error: string) => ({ ok: false, error }) as const;

function parseDocument(text: string): unknown {
  if (/^\s*\{/.test(text)) return JSON.parse(text);
  // Checking for repeated keys takes quadratic time, and expanded aliases can take exponential.
  return parseYaml(text, { uniqueKeys: false, maxAliasCount: 50, logLevel: "silent" });
}

class TooManySchemas extends Error {}

const types = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const bounds = [
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
] as const satisfies readonly string[];

/** Reads schemas from one document, following references inside it only. */
class Schemas {
  private read = 0;
  constructor(private readonly document: unknown) {}

  restart() {
    this.read = 0;
  }

  private pointer(reference: string) {
    if (!reference.startsWith("#/")) return;
    let value = this.document;
    for (const part of reference.slice(2).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!isRecord(value) || !Object.hasOwn(value, key)) return;
      value = value[key];
    }
    return value;
  }

  /** The object itself or the one it refers to. Undefined for anything else. */
  object(value: unknown): Schema | undefined {
    let current = value;
    for (let hop = 0; hop <= openApiLimits.depth; hop++) {
      if (!isRecord(current)) return;
      if (typeof current.$ref !== "string") return current;
      current = this.pointer(current.$ref);
    }
    return;
  }

  /**
   * A JSON Schema with the keywords Carl uses and every reference replaced. Patterns are dropped:
   * a hostile one could take forever to match. What it can't follow becomes `{}`, any value.
   */
  convert(value: unknown, trail: readonly string[] = [], depth = 0): Schema {
    if (++this.read > openApiLimits.schemas) throw new TooManySchemas();
    if (!isRecord(value) || depth > openApiLimits.depth) return {};
    if (typeof value.$ref === "string") {
      if (trail.includes(value.$ref)) return {};
      return this.convert(this.pointer(value.$ref), [...trail, value.$ref], depth + 1);
    }
    const next = (inner: unknown) => this.convert(inner, trail, depth + 1);
    const nullable = value.nullable === true ? ["null"] : [];
    const named = [value.type, ...nullable].flat().filter((type) => types.has(String(type)));
    const branches = (inner: unknown) =>
      Array.isArray(inner) && inner.length ? inner.slice(0, 20).map(next) : undefined;
    const properties = isRecord(value.properties)
      ? Object.entries(value.properties)
          .filter(([name, inner]) => name !== "__proto__" && !this.readOnly(inner))
          .slice(0, 200)
          .map(([name, inner]) => [name, next(inner)] as const)
      : undefined;
    const names = new Set(properties?.map(([name]) => name));
    const required = Array.isArray(value.required)
      ? value.required.filter((name) => typeof name === "string" && names.has(name))
      : [];
    const either = branches(value.anyOf) ?? branches(value.oneOf);
    const all = branches(value.allOf);
    return {
      ...(value.type !== undefined &&
        named.length && { type: named.length > 1 ? named : named[0] }),
      ...(typeof value.description === "string" && {
        description: value.description.slice(0, 200),
      }),
      ...(Array.isArray(value.enum) &&
        value.enum.length <= 100 && {
          enum: [...list(value.enum), ...(nullable.length ? [null] : [])],
        }),
      ...Object.fromEntries(
        bounds.flatMap((name) => (typeof value[name] === "number" ? [[name, value[name]]] : [])),
      ),
      ...(properties && { properties: Object.fromEntries(properties) }),
      ...(required.length && { required }),
      ...(value.items !== undefined && { items: next(value.items) }),
      ...(isRecord(value.additionalProperties) && {
        additionalProperties: next(value.additionalProperties),
      }),
      ...(either && { anyOf: either }),
      ...(all && { allOf: all }),
    };
  }

  private readOnly(value: unknown) {
    return this.object(value)?.readOnly === true;
  }
}

interface Fields {
  readonly properties: Schema;
  readonly required: readonly unknown[];
}

/** An object schema's fields, with `allOf` parts merged. Undefined when it isn't a plain object. */
function objectFields(schema: Schema): Fields | undefined {
  if (schema.anyOf) return;
  const own = isRecord(schema.properties)
    ? { properties: schema.properties, required: list(schema.required) }
    : undefined;
  if (!schema.allOf) return own;
  const parts = list(schema.allOf).map((part) => (isRecord(part) ? objectFields(part) : undefined));
  if (own) parts.push(own);
  const merged: Fields[] = [];
  for (const part of parts) {
    if (!part) return;
    merged.push(part);
  }
  return {
    properties: Object.fromEntries(merged.flatMap(({ properties }) => Object.entries(properties))),
    required: [...new Set(merged.flatMap(({ required }) => required))],
  };
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const jsonType = /^application\/(?:[\w.+-]+\+)?json\b/i;
const formType = /^application\/x-www-form-urlencoded\b/i;

/** The first content type Carl can send, or undefined when there is none. */
function bodyContent(content: Schema) {
  for (const [format, wanted] of [
    ["json", jsonType],
    ["form", formType],
    ["json", /^\*\/\*$/],
  ] as const) {
    const type = Object.keys(content).find((name) => wanted.test(name));
    if (type) return { format, schema: isRecord(content[type]) ? content[type].schema : undefined };
  }
  return;
}

const methods = ["get", "post", "put", "patch", "delete"] as const;
const upper = { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE" } as const;

const places = ["path", "query", "header"] as const;

interface Candidate {
  readonly path: string;
  readonly method: (typeof methods)[number];
  readonly shared: readonly unknown[];
  readonly source: Schema;
}

function* candidates(paths: Schema, schemas: Schemas): Generator<Candidate> {
  for (const [path, value] of Object.entries(paths)) {
    const item = schemas.object(value);
    if (!item) continue;
    for (const method of methods) {
      const source = item[method];
      if (isRecord(source)) yield { path, method, shared: list(item.parameters), source };
    }
  }
}

interface Input {
  readonly params: RestOperation["params"];
  readonly properties: readonly (readonly [string, Schema])[];
  readonly required: readonly string[];
}

/** The operation's path, query and header parameters as arguments. Cookies are never sent. */
function parameters(
  { path, shared, source }: Candidate,
  schemas: Schemas,
  credential: RestCredential,
): Input {
  const declared = new Map<
    string,
    { place: "path" | "query" | "header"; name: string; value: Schema }
  >();
  for (const raw of [...shared, ...list(source.parameters)].slice(0, 200)) {
    const value = schemas.object(raw);
    const name = text(value?.name);
    const place = places.find((known) => known === value?.in);
    if (!value || !place || !name || name === "__proto__" || name.length > 64) continue;
    if (
      place === "path" ? !path.includes(`{${name}}`) : !isSendableParameter(place, name, credential)
    )
      continue;
    declared.set(`${place}:${name}`, { place, name, value });
  }
  for (const [, name = ""] of path.matchAll(/\{([^{}]*)\}/g))
    if (!declared.has(`path:${name}`))
      declared.set(`path:${name}`, { place: "path", name, value: {} });

  const taken = new Set<string>();
  const entries = [...declared.values()].map(({ place, name, value }) => {
    const argument = taken.has(name) ? `${place}_${name}` : name;
    taken.add(argument);
    const joined = value.explode === false && place === "query";
    const schema = schemas.convert(value.schema);
    const description = text(value.description).slice(0, 200);
    return {
      argument,
      needed: place === "path" || value.required === true,
      schema: { ...schema, ...(description && { description }) },
      parameter: { in: place, name, ...(joined && { joined: true as const }) },
    };
  });
  return {
    params: Object.fromEntries(entries.map(({ argument, parameter }) => [argument, parameter])),
    properties: entries.map(({ argument, schema }) => [argument, schema] as const),
    required: entries.filter(({ needed }) => needed).map(({ argument }) => argument),
  };
}

/** One operation's stored input schema and routing, or undefined when Carl can't call it. */
function describe(
  candidate: Candidate,
  schemas: Schemas,
  credential: RestCredential,
  loose: boolean,
) {
  const { method, path, source } = candidate;
  schemas.restart();
  const { params, properties, required } = parameters(candidate, schemas, credential);
  const operation = { method: upper[method], path, params };
  const input = (fields: Schema, needed: readonly unknown[], open: boolean) =>
    JSON.stringify({
      type: "object",
      properties: { ...Object.fromEntries(properties), ...fields },
      ...((required.length > 0 || needed.length > 0) && { required: [...required, ...needed] }),
      ...(!open && { additionalProperties: false }),
    });
  const request = method === "get" ? undefined : schemas.object(source.requestBody);
  if (!request) return { operation, schema: input({}, [], false) };

  const mustSend = request.required === true;
  const content = isRecord(request.content) ? bodyContent(request.content) : undefined;
  if (!content) return mustSend ? undefined : { operation, schema: input({}, [], false) };
  const { format } = content;
  const body = loose ? {} : schemas.convert(content.schema);
  // The body's fields as arguments of their own, so search shows them, unless one clashes.
  const fields = objectFields(body);
  if (fields && !Object.keys(fields.properties).some((name) => Object.hasOwn(params, name)))
    return {
      operation: { ...operation, body: { format, wrapped: false } },
      schema: input(fields.properties, mustSend ? fields.required : [], true),
    };
  if (Object.hasOwn(params, "body")) return;
  return {
    operation: { ...operation, body: { format, wrapped: true } },
    schema: input({ body }, mustSend ? ["body"] : [], false),
  };
}

/** The operation's input, with an open body when the document's schema for it is too large. */
function describeWithinLimits(candidate: Candidate, schemas: Schemas, credential: RestCredential) {
  for (const loose of [false, true]) {
    try {
      const described = describe(candidate, schemas, credential, loose);
      if (!described || bytes(described.schema) <= openApiLimits.schemaBytes) return described;
    } catch (error) {
      if (!(error instanceof TooManySchemas)) throw error;
    }
  }
  return;
}

const slug = (value: string) =>
  value
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);

function uniqueName(wanted: string, taken: Map<string, number>) {
  let name = wanted;
  while (taken.has(name)) {
    const count = (taken.get(wanted) ?? 1) + 1;
    taken.set(wanted, count);
    name = `${wanted}_${String(count)}`;
  }
  taken.set(name, 1);
  return name;
}

/** Reads an OpenAPI document as the tools of one connection. */
export function importOpenApi(source: string, credential: RestCredential): OpenApiImport {
  const size = bytes(source);
  if (size > openApiLimits.bytes) return failed("The OpenAPI document is larger than 4 MiB.");
  if (size > openApiLimits.yamlBytes && !/^\s*\{/.test(source))
    return failed("A YAML OpenAPI document can be up to 1 MiB. Convert a larger one to JSON.");
  let document: unknown;
  try {
    document = parseDocument(source.replace(/^\uFEFF/, ""));
  } catch {
    // The parser's message quotes the document.
    return failed("The OpenAPI document isn't valid JSON or YAML.");
  }
  if (!isRecord(document) || !/^3\.\d/.test(text(document.openapi)) || !isRecord(document.paths))
    return failed("That isn't an OpenAPI 3.x document with paths. Convert Swagger 2.0 first.");

  const schemas = new Schemas(document);
  const all = [...candidates(document.paths, schemas)];
  // Reads come first when there are too many operations to keep.
  const ordered =
    all.length > openApiLimits.operations
      ? all.toSorted((a, b) => Number(b.method === "get") - Number(a.method === "get"))
      : all;
  const taken = new Map<string, number>();
  const tools: RestToolRow[] = [];
  let total = 0;
  // Operations that don't fit cost time too, so stop looking after a few times the limit.
  for (const candidate of ordered.slice(0, 4 * openApiLimits.operations)) {
    if (tools.length >= openApiLimits.operations) break;
    const { path, method } = candidate;
    if (!/^\/(?!\/)[^\x00-\x20\x7f\\?#]*$/.test(path) || path.length > 500) continue;
    const described = describeWithinLimits(candidate, schemas, credential);
    if (!described) continue;
    const schemaSize = bytes(described.schema);
    if (total + schemaSize > openApiLimits.totalSchemaBytes) continue;
    total += schemaSize;
    const { operationId, summary, description } = candidate.source;
    const id = slug(text(operationId)) || slug(`${method}${path}`);
    const about = [text(summary), text(description)].filter(Boolean).join(". ");
    const reads =
      method === "get" && !namesChange(`${text(operationId)} ${path.replace(/\{[^{}]*\}/g, " ")}`);
    tools.push({
      name: uniqueName(id, taken),
      description: truncateUtf8(
        `${upper[method]} ${path} ${about.slice(0, 600)}`.replace(/\s+/g, " ").trim(),
        600,
      ),
      input_schema: described.schema,
      annotations: JSON.stringify({
        readOnlyHint: reads,
        destructiveHint: method === "delete",
        rest: described.operation,
      }),
    });
  }
  if (!tools.length) return failed("The OpenAPI document has no operations that Carl can call.");
  return { ok: true, tools, skipped: all.length - tools.length };
}
