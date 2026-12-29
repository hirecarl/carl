import { describe, expect, it } from "vitest";
import {
  argumentsNameChange,
  genericRestTools,
  requestLine,
  restCredential,
  restRequest,
  restTarget,
} from "./request.js";
import type { RestOperation } from "./request.js";

const base = "https://api.example.com/v1";
const bearer = { type: "bearer" } as const;
const read = { generic: "read" } as const;
const send = { generic: "send" } as const;

describe("requests to a REST API", () => {
  it("puts arguments in the path, query, headers and body", () => {
    const operation = {
      method: "POST",
      path: "/customers/{id}/notes",
      params: {
        id: { in: "path", name: "id" },
        tags: { in: "query", name: "tags" },
        fields: { in: "query", name: "fields", joined: true },
        filter: { in: "query", name: "filter" },
        version: { in: "header", name: "X-Api-Version" },
      },
      body: { format: "json", wrapped: false },
    } satisfies RestOperation;
    const request = restRequest(
      base,
      operation,
      {
        id: "a/b c",
        tags: ["x", "y"],
        fields: ["one", "two"],
        filter: { status: "open", since: null },
        version: "2026-01",
        text: "Hello",
        pinned: true,
      },
      bearer,
    );
    expect(request.method).toBe("POST");
    expect(request.url.href).toBe(
      "https://api.example.com/v1/customers/a%2Fb%20c/notes?tags=x&tags=y&fields=one%2Ctwo&filter%5Bstatus%5D=open",
    );
    expect(request.headers.get("x-api-version")).toBe("2026-01");
    expect(request.body).toBe('{"text":"Hello","pinned":true}');
    expect(requestLine(request)).toBe("POST api.example.com/v1/customers/a%2Fb%20c/notes");
  });

  it("sends form fields, and takes a query from the path", () => {
    const form = restRequest(
      `${base}/`,
      send,
      { method: "POST", path: "/charges", body: { amount: 5, card: { zip: "1" } }, form: true },
      bearer,
    );
    expect(form.body).toBe("amount=5&card%5Bzip%5D=1");
    expect(form.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    const get = restRequest(base, read, { path: "/items?page=2", query: { q: "a&b" } }, bearer);
    expect(get.url.href).toBe("https://api.example.com/v1/items?page=2&q=a%26b");
  });

  it.each([
    "customers",
    "https://evil.example/x",
    "//evil.example/x",
    "/../admin",
    "/a/../../admin",
    "/%2e%2e/admin",
    "/a/%2E%2e%2fadmin",
    "/%252e%252e/admin",
    "/a\\..\\admin",
    "/..;/admin",
    "/.\t./admin",
    "/a#b",
    "/a b",
    "/bad%zz",
    `/${"a".repeat(2_001)}`,
  ])("refuses the path %j", (path) => {
    expect(() => restRequest(base, read, { path }, bearer)).toThrow(/path/);
  });

  it("never treats userinfo in a path as a new host", () => {
    const { url } = restRequest(base, read, { path: "/@evil.example/x" }, bearer);
    expect(url.host).toBe("api.example.com");
  });

  it.each(["..", ".", "", "../admin", "a/../../b", "..\\x", "%2e%2e"])(
    "refuses the path argument %j",
    (id) => {
      const operation = {
        method: "GET",
        path: "/users/{id}/posts",
        params: { id: { in: "path", name: "id" } },
      } satisfies RestOperation;
      expect(() => restRequest(base, operation, { id }, bearer)).toThrow(/path/);
    },
  );

  it.each([
    "Authorization",
    "cookie",
    "Host",
    "Content-Length",
    "Transfer-Encoding",
    "X-Forwarded-Host",
    "X-HTTP-Method-Override",
    "Proxy-Authorization",
    "CF-Connecting-IP",
    "X-Api-Key",
    "bad name",
  ])("refuses the header %s", (name) => {
    const credential = { type: "header", name: "x-api-key" } as const;
    expect(() =>
      restRequest(base, read, { path: "/a", headers: { [name]: "value" } }, credential),
    ).toThrow("header");
  });

  it("refuses header values with line breaks, without repeating them", () => {
    const make = () =>
      restRequest(base, read, { path: "/a", headers: { "x-note": "a\r\nx-evil: 1" } }, bearer);
    expect(make).toThrow("characters Carl can't send");
    expect(make).not.toThrow("evil");
  });

  it("refuses a query that replaces the credential or the method", () => {
    const credential = { type: "query", name: "api_key" } as const;
    for (const query of [{ api_key: "mine" }, { API_KEY: "mine" }, { api_key: ["a"] }])
      expect(() => restRequest(base, read, { path: "/a", query }, credential)).toThrow(
        "credential itself",
      );
    expect(() => restRequest(base, read, { path: "/a?api_key[]=x" }, credential)).toThrow(
      "credential itself",
    );
    expect(() => restRequest(base, read, { path: "/a?_method=delete" }, bearer)).toThrow("method");
    expect(() =>
      restRequest(
        base,
        send,
        { method: "POST", path: "/a", form: true, body: { _method: "delete" } },
        bearer,
      ),
    ).toThrow("method");
  });

  it("only sends GET from the read tool", () => {
    const request = restRequest(base, read, { path: "/a", method: "DELETE", body: 1 }, bearer);
    expect(request).toMatchObject({ method: "GET", body: undefined });
  });
});

describe("GETs that may change data", () => {
  it.each([
    "/users/1/deactivate",
    "/mail/send",
    "/x%2Fdelete",
    "/a?action=delete",
    "/jobs/7/start",
  ])("asks for %s", (path) => {
    expect(argumentsNameChange(read, { path })).toBe(true);
  });
  it.each(["/users", "/updates?limit=5", "/search?q=how to delete a user", "/created"])(
    "reads %s",
    (path) => {
      expect(argumentsNameChange(read, { path })).toBe(false);
    },
  );
  it("checks an operation's arguments too", () => {
    const operation = {
      method: "GET",
      path: "/api/{call}",
      params: { call: { in: "path", name: "call" } },
    } satisfies RestOperation;
    expect(argumentsNameChange(operation, { call: "users.delete" })).toBe(true);
    expect(argumentsNameChange(operation, { call: "users.list" })).toBe(false);
  });
});

it("accepts an API key header that can't reframe the request", () => {
  const header = (name: string) => restCredential.safeParse({ type: "header", name }).success;
  expect(["X-Api-Key", "Authorization"].map(header)).toEqual([true, true]);
  expect(["Host", "Content-Length", "a b", "Cookie", ""].map(header)).not.toContain(true);
});

it("stores the generic tools with their own policy hints", () => {
  const [get, change] = genericRestTools(base);
  expect(restTarget(get?.annotations ?? "")).toEqual(read);
  expect(JSON.parse(change?.annotations ?? "")).toMatchObject({ destructiveHint: true });
  expect(restTarget("not json")).toBeUndefined();
  expect(restTarget("{}")).toBeUndefined();
});
