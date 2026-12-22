import {
  ValidationError,
  connectionId,
  encodeBase64Url,
  mcpPresets,
  presetNotSetUp,
} from "@carl/core";
import type { McpOAuthClients, McpPreset, McpPresetDefinition, OrgId } from "@carl/core";
import { DurableObjectOAuthClientProvider } from "agents/mcp/do-oauth-client-provider";
import { z } from "zod";
import type { McpCrypto } from "./crypto.js";

/** The error for a rejected bearer key, matched after the SDK stores it as text. */
export const keyRejected = "The server rejected the API key.";

type Tokens = Parameters<DurableObjectOAuthClientProvider["saveTokens"]>[0];
type ClientInformation = Parameters<DurableObjectOAuthClientProvider["saveClientInformation"]>[0];

const tokens = z
  .object({
    access_token: z.string(),
    token_type: z.string(),
    refresh_token: z.string().optional(),
    expires_in: z.number().optional(),
    scope: z.string().optional(),
    id_token: z.string().optional(),
    expires_at: z.number().optional(),
  })
  .catchall(z.json()) satisfies z.ZodType<Tokens>;
const clientInformation = z
  .object({
    client_id: z.string(),
    client_secret: z.string().optional(),
    client_id_issued_at: z.number().optional(),
    client_secret_expires_at: z.number().optional(),
  })
  .catchall(z.json()) satisfies z.ZodType<ClientInformation>;
/**
 * A pre-registered OAuth client supplied by the operator or a workspace admin.
 */
export interface PreRegisteredSignIn {
  readonly client:
    { readonly clientId: string; readonly clientSecret?: string | undefined } | undefined;
  readonly notSetUp?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly params?: Readonly<Record<string, string>> | undefined;
}

export const ownAppPurpose = (org: OrgId | null) => `oauth-app/${org ?? ""}`;

/** How a preset signs in when its vendor has no dynamic registration, or undefined. */
export function preRegisteredSignIn(
  preset: McpPreset | null | undefined,
  clients: McpOAuthClients,
): PreRegisteredSignIn | undefined {
  const oauthClient = preset ? mcpPresets[preset].oauthClient : undefined;
  if (!preset || !oauthClient) return;
  return {
    client: clients[oauthClient.vendor],
    notSetUp: presetNotSetUp(preset, {}) ?? "",
    scopes: oauthClient.scopes,
    params: oauthClient.params,
  };
}

const verifierEntry = z.object({ sealed: z.string(), expires: z.number() });
const oauthTtlMs = 10 * 60 * 1_000;

export function mcpClientUrl(baseUrl: string, workspace: string) {
  return new URL(`/mcp/client/${encodeURIComponent(workspace)}`, baseUrl);
}

export function mcpCallbackUrl(baseUrl: string, workspace: string) {
  return new URL(`/mcp/callback/${encodeURIComponent(workspace)}`, baseUrl).href;
}

export function mcpClientMetadata(
  callbackUrl: string,
): DurableObjectOAuthClientProvider["clientMetadata"] {
  return {
    client_name: "Carl",
    client_uri: new URL(callbackUrl).origin,
    grant_types: ["authorization_code", "refresh_token"],
    redirect_uris: [callbackUrl],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/**
 * The one redirect URL for pre-registered OAuth apps, registered once with each vendor. The
 * workspace travels in the state's nonce instead of the path.
 */
export function mcpSharedCallbackUrl(baseUrl: string) {
  return new URL("/mcp/callback", baseUrl).href;
}

/** A state nonce for the shared callback: `<workspace>~<random>`. */
const sharedNonce = /^([A-Za-z0-9_]{1,64})~[\w-]{21}$/;

export function mcpCallbackState(url: URL) {
  const state = url.searchParams.get("state");
  if (!state || (!url.searchParams.has("code") && !url.searchParams.has("error"))) return;
  const [nonce, id, ...extra] = state.split(".");
  const connection = connectionId.safeParse(id);
  if (!connection.success || !nonce || extra.length) return;
  if (/^[\w-]{21}$/.test(nonce)) return { state, id: connection.data, workspace: undefined };
  const workspace = sharedNonce.exec(nonce)?.[1];
  return workspace ? { state, id: connection.data, workspace } : undefined;
}

export class EncryptedMcpOAuthProvider extends DurableObjectOAuthClientProvider {
  private generation = 0;
  private retired = false;
  private verifierState: string | undefined;

  constructor(
    storage: DurableObjectStorage,
    workspace: string,
    callback: string,
    clientMetadataUrl: string | undefined,
    private readonly cipher: McpCrypto,
    private readonly bearer: (id: string) => (() => Promise<string | undefined>) | undefined,
    private readonly preRegistered: (id: string) => Promise<PreRegisteredSignIn | undefined>,
    private readonly presetFor: (id: string) => McpPresetDefinition | undefined,
  ) {
    super(storage, workspace, callback, clientMetadataUrl ? { clientMetadataUrl } : {});
    this.metadataUrl = clientMetadataUrl;
    // The SDK reads this to choose a client ID metadata document over dynamic registration, and
    // the connection it serves is only known later, so decide on each read.
    Object.defineProperty(this, "clientMetadataUrl", {
      get: () => this.ownMetadataUrl(),
      configurable: true,
    });
  }

  private readonly metadataUrl: string | undefined;

  private registrationPreset() {
    if (this.signInFirst) return;
    let id: string;
    try {
      id = this.serverId;
    } catch {
      // The SDK sets the connection before it signs in.
      return;
    }
    return this.presetFor(id);
  }

  private ownMetadataUrl() {
    const preset = this.registrationPreset();
    return preset?.registerClient || preset?.tokenEndpointAuthMethod ? undefined : this.metadataUrl;
  }

  override get clientMetadata() {
    const metadata = mcpClientMetadata(this.redirectUrl);
    const method = this.registrationPreset()?.tokenEndpointAuthMethod;
    return method ? { ...metadata, token_endpoint_auth_method: method } : metadata;
  }

  get signInFirst() {
    return new URL(this.redirectUrl).pathname === "/mcp/callback";
  }

  /**
   * On the shared callback, the nonce names the workspace so the router can find it. The stored
   * state matches the SDK's own, which checks it on the callback.
   */
  override async state() {
    if (!this.signInFirst) return super.state();
    const random = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))).slice(0, 21);
    const nonce = `${this.clientName}~${random}`;
    if (!this.retired) {
      await this.storage.put(this.stateKey(nonce), {
        nonce,
        serverId: this.serverId,
        clientId: this.clientId,
        createdAt: Date.now(),
      });
    }
    return `${nonce}.${this.serverId}`;
  }

  override retire() {
    super.retire();
    this.retired = true;
    this.generation++;
  }

  override revive() {
    super.revive();
    this.retired = false;
    this.generation++;
  }

  private oauthKey(purpose: string) {
    return `/${this.clientName}/${this.serverId}/carl/${purpose}`;
  }

  private isCurrent(generation: number) {
    return !this.retired && generation === this.generation;
  }

  private async save(purpose: string, value: object) {
    const generation = this.generation;
    if (this.retired) return;
    const sealed = await this.cipher.seal(
      this.clientName,
      this.serverId,
      purpose,
      JSON.stringify(value),
    );
    if (this.isCurrent(generation)) this.storage.kv.put(this.oauthKey(purpose), sealed);
  }

  private async read<Output>(purpose: string, schema: z.ZodType<Output>) {
    if (this.retired) return;
    const sealed = this.storage.kv.get<string | undefined>(this.oauthKey(purpose));
    if (!sealed) return;
    return schema.parse(
      JSON.parse(await this.cipher.open(this.clientName, this.serverId, purpose, sealed)),
    );
  }

  override async tokens() {
    if (this.retired) return;
    const bearer = this.bearer(this.serverId);
    if (!bearer) return this.read("tokens", tokens);
    const key = await bearer();
    return key === undefined ? undefined : { access_token: key, token_type: "Bearer" };
  }

  override saveTokens(value: Tokens) {
    return this.save("tokens", tokens.parse(value));
  }

  override async clientInformation(
    context?: Parameters<DurableObjectOAuthClientProvider["clientInformation"]>[0],
  ) {
    if (this.retired) return;
    if (!this.signInFirst) {
      const saved = await this.read("client", clientInformation);
      // A metadata document's ID saved before its preset switched to registration.
      if (saved?.client_id === this.metadataUrl && this.registrationPreset()?.registerClient)
        return;
      return saved;
    }
    const generation = this.generation;
    const signIn = await this.preRegistered(this.serverId);
    // Refuse before the redirect rather than try dynamic registration the vendor lacks.
    if (!this.isCurrent(generation) || !signIn?.client)
      throw new ValidationError(signIn?.notSetUp ?? "OAuth app is unavailable.");
    const key = this.oauthKey("issuer");
    const issuer = this.storage.kv.get<string | undefined>(key);
    if (context && issuer && issuer !== context.issuer)
      throw new ValidationError("The OAuth app's authorization server changed.");
    if (context && !issuer) this.storage.kv.put(key, context.issuer);
    const { clientId, clientSecret } = signIn.client;
    this.clientId = clientId;
    return {
      client_id: clientId,
      ...(clientSecret && { client_secret: clientSecret }),
      ...(context && { issuer: context.issuer }),
    };
  }

  override saveClientInformation(info: ClientInformation) {
    this.clientId = info.client_id;
    if (this.signInFirst) return Promise.resolve();
    return this.save("client", clientInformation.parse(info));
  }

  override async invalidateCredentials(
    scope: Parameters<DurableObjectOAuthClientProvider["invalidateCredentials"]>[0],
  ) {
    if (this.retired) return;
    if (scope === "all" || scope === "tokens") this.storage.kv.delete(this.oauthKey("tokens"));
    if (scope === "all" || scope === "client") this.storage.kv.delete(this.oauthKey("client"));
    if (scope === "all" || scope === "verifier") await this.deleteCodeVerifier();
    await super.invalidateCredentials(scope);
  }

  override async saveCodeVerifier(verifier: string) {
    if (this.retired) return;
    const generation = this.generation;
    const challenge = encodeBase64Url(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
    );
    const purpose = `verifier/${challenge}`;
    const sealed = await this.cipher.seal(this.clientName, this.serverId, purpose, verifier);
    if (!this.isCurrent(generation)) return;
    const prefix = this.oauthKey("verifier/");
    for (const [key, value] of this.storage.kv.list({ prefix })) {
      const result = verifierEntry.safeParse(value);
      if (!result.success || result.data.expires <= Date.now()) this.storage.kv.delete(key);
    }
    this.storage.kv.put(this.oauthKey(purpose), { sealed, expires: Date.now() + oauthTtlMs });
  }

  override async redirectToAuthorization(url: URL) {
    if (this.bearer(this.serverId)) throw new ValidationError(keyRejected);
    const signIn = this.signInFirst ? await this.preRegistered(this.serverId) : undefined;
    if (signIn) {
      // Explicit scopes replace scopes advertised by the server.
      const { scopes, params } = signIn;
      if (scopes) url.searchParams.set("scope", scopes.join(" "));
      for (const [name, value] of Object.entries(params ?? {})) url.searchParams.set(name, value);
    }
    const state = url.searchParams.get("state");
    const challenge = url.searchParams.get("code_challenge");
    if (state && challenge && !this.retired) {
      this.storage.kv.put(this.oauthKey(`challenge/${state}`), challenge);
    }
    await super.redirectToAuthorization(url);
  }

  override async runWithCodeVerifierState<T>(
    state: string,
    callback: () => Promise<T>,
  ): Promise<T> {
    this.verifierState = state;
    try {
      return await callback();
    } finally {
      this.verifierState = undefined;
    }
  }

  override async codeVerifier() {
    const purpose = this.verifierPurpose();
    const result = purpose && verifierEntry.safeParse(this.storage.kv.get(this.oauthKey(purpose)));
    if (!purpose || !result || !result.success || result.data.expires <= Date.now()) {
      throw new ValidationError("The OAuth verifier expired.");
    }
    return this.cipher.open(this.clientName, this.serverId, purpose, result.data.sealed);
  }

  override deleteCodeVerifier() {
    const purpose = this.verifierPurpose();
    if (!this.retired && this.verifierState) {
      if (purpose) this.storage.kv.delete(this.oauthKey(purpose));
      this.storage.kv.delete(this.oauthKey(`challenge/${this.verifierState}`));
    }
    return Promise.resolve();
  }

  private verifierPurpose() {
    if (!this.verifierState) return;
    const challenge = this.storage.kv.get<string | undefined>(
      this.oauthKey(`challenge/${this.verifierState}`),
    );
    return challenge && `verifier/${challenge}`;
  }
}
