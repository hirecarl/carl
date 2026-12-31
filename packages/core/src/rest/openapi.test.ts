import { expect, it } from "vitest";
import { importOpenApi, openApiLimits } from "./openapi.js";
import { restTarget } from "./request.js";
import type { RestCredential } from "./request.js";

const bearer = { type: "bearer" } as const;

function document(paths: object, components: object = {}) {
  return JSON.stringify({ openapi: "3.1.0", info: { title: "t" }, paths, components });
}

function read(source: string, credential: RestCredential = bearer) {
  const result = importOpenApi(source, credential);
  if (!result.ok) throw new Error(result.error);
  return {
    ...result,
    tools: result.tools.map((tool) => ({
      ...tool,
      schema: JSON.parse(tool.input_schema) as Record<string, unknown>,
      hints: JSON.parse(tool.annotations) as Record<string, unknown>,
      target: restTarget(tool.annotations),
    })),
  };
}

const customers = {
  "/customers/{id}": {
    parameters: [{ $ref: "#/components/parameters/Id" }],
    get: { operationId: "getCustomer", summary: "Get one customer" },
    patch: {
      operationId: "updateCustomer",
      requestBody: {
        required: true,
        content: { "application/json": { schema: { $ref: "#/components/schemas/Customer" } } },
      },
    },
    delete: { summary: "Remove a customer" },
  },
};
const components = {
  parameters: { Id: { name: "id", in: "path", required: true, schema: { type: "string" } } },
  schemas: {
    Customer: {
      allOf: [
        { $ref: "#/components/schemas/Named" },
        {
          type: "object",
          properties: {
            created: { type: "string", readOnly: true },
            parent: { $ref: "#/components/schemas/Customer" },
            plan: { type: "string", nullable: true, pattern: "(a+)+$" },
          },
        },
      ],
    },
    Named: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
  },
};

it("imports operations with their references as tools", () => {
  const { tools, skipped } = read(document(customers, components));
  expect(skipped).toBe(0);
  expect(tools.map(({ name }) => name)).toEqual([
    "getCustomer",
    "updateCustomer",
    "delete_customers_id",
  ]);
  const [get, update, remove] = tools;
  expect(get?.description).toBe("GET /customers/{id} Get one customer");
  expect(get?.schema).toEqual({
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  });
  expect(get?.hints).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect(update?.hints).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  expect(remove?.hints).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  // Body fields are arguments of their own; read-only fields, patterns and cycles are left out.
  expect(update?.schema).toMatchObject({
    properties: { id: {}, name: { type: "string" }, plan: { type: ["string", "null"] } },
    required: ["id", "name"],
  });
  expect(update?.input_schema).not.toMatch(/created|pattern|\$ref/);
  expect(update?.target).toEqual({
    method: "PATCH",
    path: "/customers/{id}",
    params: { id: { in: "path", name: "id" } },
    body: { format: "json", wrapped: false },
  });
});

it("reads YAML and ignores the document's servers", () => {
  const { tools } = read(
    [
      "openapi: 3.0.3",
      "servers: [{ url: 'https://evil.example' }]",
      "paths:",
      "  /items:",
      "    get:",
      "      parameters:",
      "        - { name: tags, in: query, explode: false, schema: { type: array } }",
      "      responses: { 200: { description: ok } }",
    ].join("\n"),
  );
  expect(tools).toHaveLength(1);
  expect(tools[0]?.annotations).not.toContain("evil");
  expect(tools[0]?.target).toMatchObject({ params: { tags: { in: "query", joined: true } } });
});

it("wraps a body that isn't a plain object or clashes, and skips uploads", () => {
  const json = (schema: object) => ({
    requestBody: { required: true, content: { "application/json": { schema } } },
  });
  const { tools, skipped } = read(
    document({
      "/list": { post: json({ type: "array", items: { type: "string" } }) },
      "/clash/{id}": { put: json({ type: "object", properties: { id: { type: "string" } } }) },
      "/upload": {
        post: { requestBody: { required: true, content: { "multipart/form-data": {} } } },
      },
    }),
  );
  expect(skipped).toBe(1);
  expect(tools.map(({ target }) => target)).toMatchObject([
    { body: { wrapped: true } },
    { body: { wrapped: true } },
  ]);
  expect(tools[1]?.schema.required).toEqual(["id", "body"]);
});

it("leaves out the credential, reserved headers and cookies", () => {
  const parameter = (name: string, place: string) => ({ name, in: place, required: true });
  const source = document({
    "/a": {
      get: {
        parameters: [
          parameter("api_key", "query"),
          parameter("Authorization", "header"),
          parameter("X-HTTP-Method-Override", "header"),
          parameter("session", "cookie"),
          parameter("Api-Version", "header"),
        ],
      },
    },
  });
  const { tools } = read(source, { type: "query", name: "api_key" });
  expect(tools[0]?.schema).toMatchObject({ required: ["Api-Version"] });
});

it("asks before a GET whose name or path reads like a change", () => {
  const { tools } = read(
    document({
      "/users/{updateId}": { get: {} },
      "/users/{id}/deactivate": { get: {} },
      "/x": { get: { operationId: "deleteEverything" } },
    }),
  );
  expect(tools.map(({ hints }) => hints.readOnlyHint)).toEqual([true, false, false]);
});

it("gives repeated names a suffix", () => {
  const get = { operationId: "list" };
  const { tools } = read(document({ "/a": { get }, "/b": { get }, "/c": { get } }));
  expect(tools.map(({ name }) => name)).toEqual(["list", "list_2", "list_3"]);
});

it("keeps 500 operations, reads first", () => {
  const paths = Object.fromEntries(
    Array.from({ length: 400 }, (_, i) => [`/p${String(i)}`, { post: {}, get: {} }]),
  );
  const { tools, skipped } = read(document(paths));
  expect(tools).toHaveLength(openApiLimits.operations);
  expect(skipped).toBe(300);
  expect(
    tools.filter(({ target }) => target && "method" in target && target.method === "GET"),
  ).toHaveLength(400);
});

it("bounds references that nest or fan out", () => {
  const schemas = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `S${String(i)}`,
      {
        type: "object",
        properties: Object.fromEntries(
          ["a", "b", "c", "d"].map((key) => [
            key,
            { $ref: `#/components/schemas/S${String(i + 1)}` },
          ]),
        ),
      },
    ]),
  );
  const body = {
    requestBody: {
      required: true,
      content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } },
    },
  };
  const started = performance.now();
  const { tools } = read(document({ "/deep": { post: body } }, { schemas }));
  expect(performance.now() - started).toBeLessThan(2_000);
  // Too large to describe, so the body is any JSON and the API checks it.
  expect(tools[0]?.schema).toMatchObject({ properties: { body: {} }, required: ["body"] });
});

it("does not follow references outside the document", () => {
  const { tools } = read(
    document({
      "/a": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { $ref: "https://evil.example/s.json" } } },
          },
        },
      },
      "/b": { $ref: "https://evil.example/path.json" },
      "/c": { get: { parameters: [{ $ref: "#/paths" }, { $ref: "#/__proto__" }] } },
    }),
  );
  expect(tools).toHaveLength(2);
  expect(JSON.stringify(tools)).not.toContain("evil");
});

it("limits the stored schemas of one connection", () => {
  const properties = Object.fromEntries(
    Array.from({ length: 200 }, (_, index) => [
      `field_${String(index)}`,
      { type: "string", description: "d".repeat(80) },
    ]),
  );
  const content = { "application/json": { schema: { $ref: "#/components/schemas/Big" } } };
  const paths = Object.fromEntries(
    Array.from({ length: 400 }, (_, index) => [
      `/a${String(index)}`,
      { post: { requestBody: { content } } },
    ]),
  );
  const { tools, skipped } = read(
    document(paths, { schemas: { Big: { type: "object", properties } } }),
  );
  const total = tools.reduce((sum, tool) => sum + tool.input_schema.length, 0);
  expect(total).toBeGreaterThan(openApiLimits.totalSchemaBytes / 2);
  expect(total).toBeLessThanOrEqual(openApiLimits.totalSchemaBytes);
  expect(skipped).toBe(400 - tools.length);
  expect(skipped).toBeGreaterThan(0);
});

it("refuses other documents with fixed messages", () => {
  const error = (source: string) => {
    const result = importOpenApi(source, bearer);
    return result.ok ? "" : result.error;
  };
  expect(error("{ secret")).toBe("The OpenAPI document isn't valid JSON or YAML.");
  expect(error('{"swagger":"2.0","paths":{}}')).toContain("OpenAPI 3.x");
  expect(error(document({}))).toContain("no operations");
  expect(error(document({ "//evil.example/x": { get: {} } }))).toContain("no operations");
  expect(error(`{${" ".repeat(openApiLimits.bytes)}}`)).toContain("larger than 4 MiB");
  expect(error(`a: ${"b".repeat(openApiLimits.yamlBytes)}`)).toContain("up to 1 MiB");
  const bomb = ["a: &a [x,x,x,x,x,x,x,x,x]"];
  for (const [from, to] of ["ab", "bc", "cd", "de", "ef", "fg"].map((pair) => [pair[0], pair[1]]))
    bomb.push(
      `${String(to)}: &${String(to)} [${Array(9)
        .fill(`*${String(from)}`)
        .join(",")}]`,
    );
  expect(error(bomb.join("\n"))).toContain("isn't valid");
});
