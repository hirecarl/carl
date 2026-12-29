import { z } from "zod";

/**
 * Vendors whose sign-in needs an OAuth client registered with the vendor in advance, because
 * they offer no dynamic client registration. Each vendor's client ID and secret come from this
 * pair of Worker variables: hosted Carl registers one app per vendor, self-hosters their own.
 */
export const mcpOAuthVendor = z.enum(["hubspot", "asana", "google"]);
export type McpOAuthVendor = z.output<typeof mcpOAuthVendor>;

interface PreRegisteredClient {
  readonly vendor: McpOAuthVendor;
  /**
   * The scopes to ask for, in place of every scope the server lists. Read and write scopes both,
   * because write tools still run after a member approves them.
   */
  readonly scopes?: readonly string[];
  /** Extra authorization request parameters, such as Google's offline access for refresh tokens. */
  readonly params?: Readonly<Record<string, string>>;
}

export interface McpPresetDefinition {
  readonly name: string;
  readonly url: string;
  /**
   * OAuth relies on the vendor's dynamic client registration or client metadata documents,
   * unless `oauthClient` names a pre-registered client.
   */
  readonly auth: "oauth" | "bearer";
  /** OAuth presets whose vendor has no dynamic client registration. */
  readonly oauthClient?: PreRegisteredClient;
  /**
   * OAuth presets whose vendor advertises client ID metadata documents but rejects them when
   * exchanging the code: Carl registers a client dynamically instead.
   */
  readonly registerClient?: true;
  /** Require dynamic registration with this token endpoint authentication method. */
  readonly tokenEndpointAuthMethod?: "client_secret_post";
  /** Personal data such as mail: the connection is private to the member who connects it. */
  readonly private?: true;
  /**
   * Tools that run without approval (ADR 0028). Only tools the vendor documents as reads,
   * checked against its published tool list. Every other tool asks first.
   */
  readonly readOnly: ReadonlySet<string>;
  readonly alwaysAllowWrites?: ReadonlyMap<string, readonly string[]>;
  /** What Carl can do with the connection, for the catalog and connected message. */
  readonly capabilities: string;
  /** Other words that name the preset in requests and in `connect`. */
  readonly aliases?: readonly string[];
  /** Bearer presets: the key form's label and where to create the key. */
  readonly key?: { readonly label: string; readonly help: string };
  /** The vendor's MCP documentation. */
  readonly docs: string;
}
