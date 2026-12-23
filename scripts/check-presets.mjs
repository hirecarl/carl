import { readLimitedText } from "../apps/agent/src/mcp/http.ts";
import { findMcpPreset, mcpPresets } from "../packages/core/src/mcp/presets.ts";

const protocolVersion = "2025-11-25";
const aliveStatuses = new Set([400, 401, 403, 405]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const transient = (status) => status === 429 || status >= 500;

function httpsUrl(value) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url : null;
}

export function evaluateOAuth(preset, metadata) {
  const problems = [];
  for (const field of ["authorization_endpoint", "token_endpoint"]) {
    if (!httpsUrl(metadata[field])) problems.push(`${field} must be HTTPS`);
  }
  if (
    !Array.isArray(metadata.code_challenge_methods_supported) ||
    !metadata.code_challenge_methods_supported.includes("S256")
  ) {
    problems.push("S256 PKCE is not advertised");
  }

  const requiresRegistration = preset.registerClient || preset.tokenEndpointAuthMethod;
  const usesMetadataDocument =
    !preset.oauthClient &&
    !requiresRegistration &&
    metadata.client_id_metadata_document_supported === true;
  if (
    (requiresRegistration || (!preset.oauthClient && !usesMetadataDocument)) &&
    !httpsUrl(metadata.registration_endpoint)
  ) {
    problems.push("HTTPS dynamic registration endpoint is missing");
  }

  const supported = metadata.token_endpoint_auth_methods_supported;
  const usable = preset.tokenEndpointAuthMethod
    ? [preset.tokenEndpointAuthMethod]
    : usesMetadataDocument
      ? ["none"]
      : ["none", "client_secret_basic", "client_secret_post"];
  if (
    supported !== undefined &&
    (!Array.isArray(supported) ||
      (supported.length > 0 && !usable.some((method) => supported.includes(method))))
  ) {
    problems.push(`token endpoint offers none of ${usable.join(", ")}`);
  }
  return problems;
}

class ProbeError extends Error {
  constructor(message, status = "broken") {
    super(message);
    this.status = status;
  }
}

async function request(url, { signal, fetcher, initialize = false, metadata = false }) {
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    let target = url;
    try {
      for (let hop = 0; ; hop++) {
        const response = await fetcher(target, {
          redirect: "manual",
          signal: timeout,
          headers: {
            "User-Agent": "MCP-Preset-Smoke-Check/1.0",
            Accept: metadata ? "application/json" : "application/json, text/event-stream",
            ...(metadata && { "MCP-Protocol-Version": protocolVersion }),
            ...(initialize && { "Content-Type": "application/json" }),
          },
          method: initialize ? "POST" : "GET",
          body: initialize
            ? JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion,
                  capabilities: {},
                  clientInfo: { name: "MCP Preset Smoke Check", version: "1.0" },
                },
              })
            : undefined,
        });
        const { status, headers } = response;
        const location = headers.get("location");
        if (!initialize && redirectStatuses.has(status) && location) {
          await response.body?.cancel();
          target = httpsUrl(URL.parse(location, target)?.href);
          if (!target || hop >= 5) throw new ProbeError("invalid metadata or MCP redirect");
          continue;
        }
        if (metadata && response.ok) {
          const body = await readLimitedText(response.body, 128 * 1024);
          if (body === undefined) throw new ProbeError("metadata exceeds 128 KiB");
          return { status, headers, body };
        }
        await response.body?.cancel();
        if (transient(status)) throw new ProbeError(`HTTP ${status}`, "unreachable");
        return { status, headers };
      }
    } catch (error) {
      if (error instanceof ProbeError && error.status === "broken") throw error;
      if (initialize || attempt || signal.aborted) {
        throw new ProbeError(
          signal.aborted
            ? "run deadline reached"
            : error instanceof ProbeError
              ? error.message
              : timeout.aborted
                ? "request timed out"
                : "network error",
          "unreachable",
        );
      }
    }
  }
}

function resourceHint(response) {
  if (response.status !== 401) return;
  const match = response.headers
    .get("www-authenticate")
    ?.match(/\bresource_metadata\s*=\s*(?:"([^"]+)"|([^\s,]+))/i);
  return match?.[1] ?? match?.[2];
}

async function discover(urls, options, label) {
  let unavailable;
  for (const url of new Set(urls.map(String))) {
    let result;
    try {
      result = await request(url, { ...options, metadata: true });
    } catch (error) {
      if (!(error instanceof ProbeError) || error.status !== "unreachable") throw error;
      unavailable ??= error;
      continue;
    }
    if (result.body === undefined) continue;
    try {
      const value = JSON.parse(result.body);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    // Some discovery paths return a generic HTML page with HTTP 200.
  }
  if (unavailable) throw new ProbeError(`${label}: ${unavailable.message}`, "unreachable");
}

async function getChallenge(url, options) {
  const endpoint = await request(url, options);
  const hint = resourceHint(endpoint);
  if (hint || endpoint.status === 401) return hint;
  try {
    return resourceHint(await request(url, { ...options, initialize: true }));
  } catch (error) {
    if (!(error instanceof ProbeError) || error.status !== "unreachable") throw error;
    // Initialize is optional. Discovery can still succeed over GET.
  }
}

export async function checkPreset(preset, options) {
  try {
    const url = new URL(preset.url);
    if (preset.auth === "bearer") {
      const { status } = await request(url, options);
      if (aliveStatuses.has(status) || (status >= 200 && status < 300)) {
        return { status: "ok", detail: `MCP endpoint responded (HTTP ${status})` };
      }
      throw new ProbeError(`MCP endpoint returned HTTP ${status}`);
    }

    const hint = await getChallenge(url, options);
    const hintedUrl = httpsUrl(hint);
    if (hint && !hintedUrl) throw new ProbeError("resource metadata URL must be HTTPS");
    const resourcePath = "/.well-known/oauth-protected-resource";
    const pathAware = new URL(resourcePath + url.pathname.replace(/\/$/, ""), url);
    pathAware.search = url.search;
    const resource = await discover(
      [hintedUrl, pathAware, new URL(resourcePath, url)].filter(Boolean),
      options,
      "protected resource metadata",
    );
    // The SDK discovers authorization metadata at the MCP origin when no issuer is advertised.
    const firstIssuer = resource?.authorization_servers?.[0];
    const issuer = firstIssuer === undefined ? new URL("/", url) : httpsUrl(firstIssuer);
    if (!issuer) throw new ProbeError("authorization server URL must be HTTPS");
    const path = issuer.pathname.replace(/\/$/, "");
    const oidc = "/.well-known/openid-configuration";
    const metadata = await discover(
      [
        new URL(`/.well-known/oauth-authorization-server${path}`, issuer),
        new URL(oidc + path, issuer),
        new URL(path + oidc, issuer),
      ],
      options,
      "authorization server metadata",
    );
    if (!metadata) throw new ProbeError("authorization server metadata not found");
    if (metadata.issuer !== issuer.href && metadata.issuer !== issuer.href.replace(/\/$/, "")) {
      throw new ProbeError("metadata issuer does not match the discovered authorization server");
    }

    const problems = evaluateOAuth(preset, metadata);
    if (problems.length) throw new ProbeError(problems.join("; "));
    return { status: "ok", detail: "OAuth metadata compatible" };
  } catch (error) {
    if (!(error instanceof ProbeError)) throw error;
    return { status: error.status, detail: error.message };
  }
}

async function main(args) {
  const keys = args.length ? args.map(findMcpPreset) : Object.keys(mcpPresets);
  const invalid = args.filter((_, index) => !keys[index]);
  if (invalid.length) {
    console.error(`Unknown presets: ${invalid.join(", ")}`);
    return 1;
  }
  const presets = [...new Set(keys)];
  const queue = presets.entries();
  const results = [];
  const options = { signal: AbortSignal.timeout(60_000), fetcher: fetch };
  await Promise.all(
    Array.from({ length: Math.min(8, presets.length) }, async () => {
      for (const [index, key] of queue) {
        const result = options.signal.aborted
          ? { status: "unreachable", detail: "run deadline reached" }
          : await checkPreset(mcpPresets[key], options);
        results[index] = { key, ...result };
      }
    }),
  );
  const counts = { ok: 0, broken: 0, unreachable: 0 };
  for (const { key, status, detail } of results) {
    counts[status]++;
    const label = status === "unreachable" ? "WARNING unreachable" : status;
    console.log(`${key}: ${label} (${detail})`);
  }
  console.log(
    `Summary: ${counts.ok} ok, ${counts.broken} broken, ${counts.unreachable} unreachable`,
  );
  return counts.broken || counts.unreachable === presets.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
