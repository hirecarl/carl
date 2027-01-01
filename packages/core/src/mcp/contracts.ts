import { z } from "zod";
import type { JSONSchema7 } from "ai";
import { memberId, orgId, taskId } from "../ids.js";

import { mcpPreset } from "./presets.js";

export const connectionId = z.string().regex(/^c_[a-z2-7]{8}$/);
export const mcpActor = z.object({ memberId, orgId: orgId.optional() });
export type McpActor = z.output<typeof mcpActor>;

export const mcpOwnApp = z.object({
  clientId: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^\s\x00-\x1f\x7f]+$/),
  clientSecret: z
    .string()
    .max(4096)
    .regex(/^[^\x00-\x1f\x7f]*$/)
    .optional(),
  scopes: z
    .string()
    .trim()
    .max(2048)
    .regex(/^[\x21\x23-\x5b\x5d-\x7e ]*$/)
    .optional(),
});
export type McpOwnApp = z.output<typeof mcpOwnApp>;

export const mcpToolRequest = z.object({
  taskId,
  actor: mcpActor,
  connectionId,
  tool: z.string().min(1).max(128),
  args: z.record(z.string(), z.json()),
  deadline: z.int().positive().optional(),
  /** A member approved this exact call, so an Ask tool may run. */
  approved: z.boolean().optional(),
  /** The method and address the member approved, for a REST API's tool. */
  request: z.string().max(8_192).optional(),
  /** Outside text started this scheduled run, so an admin's `allow` doesn't cover writes. */
  outsideTrigger: z.literal(true).optional(),
  /** Missing trust state is treated as untrusted by the workspace. */
  readUntrusted: z.boolean().optional(),
  grantUntrusted: z.boolean().optional(),
  /** A schedule's test run: only known read tools run (ADR 0034). */
  readOnly: z.literal(true).optional(),
});
export type McpToolRequest = z.input<typeof mcpToolRequest>;
export type McpToolResult =
  | { ok: true; text: string }
  /** `request` is set on `approval_required` for a REST API's tool. */
  | { ok: false; code: string; message: string; request?: string };

export const mcpSearchRequest = z.object({
  taskId,
  actor: mcpActor,
  query: z.string().min(1).max(500),
  /** A connection name or ID the model passed to narrow the search. */
  connection: z.string().min(1).max(64).optional(),
  /** A routed task's connections; search looks nowhere else. */
  connectionIds: connectionId.array().optional(),
});
export type McpSearchRequest = z.input<typeof mcpSearchRequest>;

/** One search hit. `description` is server text, so the model sees it labeled untrusted. */
export interface McpSearchMatch {
  /** The name to pass to `call_tool`: `<connectionId>/<tool>`. */
  readonly name: string;
  readonly connection: string;
  readonly description: string;
  readonly input: string;
  /** Present on Ask tools: a member approves each call before it runs. */
  readonly approval?: "required";
  /** Workspace-verified preset endpoint, used only for grant trust. */
  readonly pinnedPreset?: true;
}
export type McpSearchResult =
  | { readonly ok: true; readonly matches: readonly McpSearchMatch[] }
  | { readonly ok: false; readonly message: string };

export interface McpToolSpec {
  readonly connectionId: string;
  readonly connectionName: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JSONSchema7;
  /** Never "off": the workspace does not offer Off tools. */
  readonly policy: "auto" | "ask";
}

/** A JSON Schema for an object, as MCP tools declare their input. */
export const mcpInputSchema = z.object({ type: z.literal("object") }).catchall(z.json());

/** A connection the task's member may use, described in Carl's words, never the server's. */
export const mcpCatalogEntry = z.object({
  connectionId,
  name: z.string().min(1),
  summary: z.string(),
  preset: mcpPreset.optional().catch(undefined),
  private: z.boolean(),
});
export type McpCatalogEntry = Readonly<z.output<typeof mcpCatalogEntry>>;

export type McpArguments = z.output<typeof mcpToolRequest>["args"];

/** The most of one call's result Carl keeps; the model sees a preview of large results. */
export const mcpResultLimit = 256 * 1024;
const encoder = new TextEncoder();
export function truncateUtf8(value: string, maximum: number) {
  // One UTF-16 code unit always needs at least one UTF-8 byte.
  const candidate = value.slice(0, maximum);
  const bytes = encoder.encode(candidate);
  if (candidate.length === value.length && bytes.length <= maximum) return candidate;
  // A streaming decode drops an incomplete code point at the truncation boundary.
  return new TextDecoder().decode(bytes.subarray(0, maximum - 3), { stream: true }) + "…";
}
