import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPreset, evaluateOAuth } from "./check-presets.mjs";

const preset = { url: "https://mcp.example.com/v2/mcp", auth: "oauth" };
const issuer = "https://login.example.com/tenant";
const metadata = {
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  registration_endpoint: `${issuer}/register`,
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
};

test("checks HTTPS endpoints and advertised S256", () => {
  assert.deepEqual(evaluateOAuth(preset, metadata), []);
  assert.deepEqual(
    evaluateOAuth(preset, {
      ...metadata,
      authorization_endpoint: "http://example.com/authorize",
      token_endpoint: undefined,
      code_challenge_methods_supported: ["plain"],
    }),
    [
      "authorization_endpoint must be HTTPS",
      "token_endpoint must be HTTPS",
      "S256 PKCE is not advertised",
    ],
  );
});

test("distinguishes pre-registered clients, CIMD and forced registration", () => {
  const noRegistration = { ...metadata, registration_endpoint: undefined };
  const cimd = { ...noRegistration, client_id_metadata_document_supported: true };
  assert.deepEqual(
    evaluateOAuth({ ...preset, oauthClient: { vendor: "example" } }, noRegistration),
    [],
  );
  assert.deepEqual(evaluateOAuth(preset, cimd), []);
  assert.match(evaluateOAuth(preset, noRegistration).join(), /registration/);
  assert.match(evaluateOAuth({ ...preset, registerClient: true }, cimd).join(), /registration/);
  assert.match(
    evaluateOAuth({ ...preset, tokenEndpointAuthMethod: "client_secret_post" }, cimd).join(),
    /registration/,
  );
});

test("checks token methods against the way Carl obtains client information", () => {
  const post = { ...metadata, token_endpoint_auth_methods_supported: ["client_secret_post"] };
  assert.deepEqual(
    evaluateOAuth({ ...preset, tokenEndpointAuthMethod: "client_secret_post" }, post),
    [],
  );
  assert.match(
    evaluateOAuth({ ...preset, tokenEndpointAuthMethod: "client_secret_post" }, metadata).join(),
    /token endpoint/,
  );
  assert.match(
    evaluateOAuth(preset, { ...post, client_id_metadata_document_supported: true }).join(),
    /token endpoint/,
  );
  assert.match(
    evaluateOAuth(preset, {
      ...metadata,
      token_endpoint_auth_methods_supported: ["private_key_jwt"],
    }).join(),
    /token endpoint/,
  );
});

function fixture(routes) {
  const calls = [];
  const options = {
    signal: new AbortController().signal,
    fetcher: async (url, init) => {
      const key = `${init.method} ${url}`;
      calls.push(key);
      const response = routes[key];
      return response ? response(init) : new Response(null, { status: 404 });
    },
  };
  return { options, calls };
}

test("initializes once and uses a challenge hint followed by SDK OpenID fallback", async () => {
  const hint = "https://mcp.example.com/resource-metadata";
  const post = `POST ${preset.url}`;
  const { options, calls } = fixture({
    [`GET ${preset.url}`]: () => new Response(null, { status: 405 }),
    [post]: (init) => {
      assert.equal(JSON.parse(init.body).method, "initialize");
      assert.equal(init.headers.Authorization, undefined);
      return new Response(null, {
        status: 401,
        headers: { "WWW-Authenticate": `Bearer resource_metadata="${hint}"` },
      });
    },
    [`GET ${hint}`]: () => Response.json({ authorization_servers: [issuer] }),
    [`GET ${issuer}/.well-known/openid-configuration`]: () => Response.json(metadata),
  });
  assert.equal((await checkPreset(preset, options)).status, "ok");
  assert.deepEqual(calls, [
    `GET ${preset.url}`,
    post,
    `GET ${hint}`,
    "GET https://login.example.com/.well-known/oauth-authorization-server/tenant",
    "GET https://login.example.com/.well-known/openid-configuration/tenant",
    `GET ${issuer}/.well-known/openid-configuration`,
  ]);
});

test("tries path-aware resource metadata, then the root, then the MCP origin as issuer", async () => {
  const { options, calls } = fixture({
    [`GET ${preset.url}`]: () => new Response(null, { status: 401 }),
    "GET https://mcp.example.com/.well-known/oauth-authorization-server": () =>
      Response.json({ ...metadata, issuer: "https://mcp.example.com" }),
  });
  assert.equal((await checkPreset(preset, options)).status, "ok");
  assert.deepEqual(calls, [
    `GET ${preset.url}`,
    "GET https://mcp.example.com/.well-known/oauth-protected-resource/v2/mcp",
    "GET https://mcp.example.com/.well-known/oauth-protected-resource",
    "GET https://mcp.example.com/.well-known/oauth-authorization-server",
  ]);
});

test("retries transient GET failures once and classifies bearer responses", async () => {
  const bearer = { ...preset, auth: "bearer" };
  for (const [http, status, attempts] of [
    [200, "ok", 1],
    [403, "ok", 1],
    [404, "broken", 1],
    [429, "unreachable", 2],
    [503, "unreachable", 2],
  ]) {
    const { options, calls } = fixture({
      [`GET ${preset.url}`]: () => new Response(null, { status: http }),
    });
    assert.equal((await checkPreset(bearer, options)).status, status);
    assert.equal(calls.length, attempts);
  }
});

test("does not resend an initialize POST after redirects or transient failures", async () => {
  for (const http of [307, 503]) {
    const { options, calls } = fixture({
      [`POST ${preset.url}`]: () =>
        new Response(null, { status: http, headers: { Location: metadata.registration_endpoint } }),
    });
    assert.equal((await checkPreset(preset, options)).status, "broken");
    assert.deepEqual(
      calls.filter((call) => call.startsWith("POST")),
      [`POST ${preset.url}`],
    );
    assert.ok(!calls.some((call) => call.endsWith("/register")));
  }
});
