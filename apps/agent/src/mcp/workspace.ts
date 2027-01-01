import {
  ValidationError,
  argumentsNameChange,
  auditToolName,
  checkOutboundUrl,
  canAlwaysAllow,
  compactInput,
  connectionId,
  decideToolPolicy,
  findMcpPreset,
  genericRestTools,
  isKnownRead,
  mcpActor,
  mcpInputSchema,
  mcpPreset,
  mcpPresets,
  mcpSearchRequest,
  mcpToolRequest,
  mentionsMcpAlias,
  presetMention,
  presetNotSetUp,
  replyPrivately,
  requestLine,
  restRequest,
  restTarget,
  scheduleConnectionLimit,
  searchDescription,
  selectConnections,
  taskId,
  truncateUtf8,
} from "@carl/core";
import type {
  AuditSetting,
  ChatPlatform,
  Logger,
  McpActor,
  McpCatalogEntry,
  McpOAuthClients,
  McpOwnApp,
  McpPreset,
  McpSearchRequest,
  McpSearchResult,
  McpToolRequest,
  McpToolResult,
  McpToolSpec,
  MemberId,
  MemberRole,
  OrgId,
  TaskId,
  ThreadRef,
  ToolPolicy,
  WorkspaceId,
} from "@carl/core";
import { z } from "zod";
import type { RecordSetting } from "../workspace-audit.js";
import {
  apiForm,
  bearerForm,
  callbackRejected,
  connectLinkExpired,
  connectedPage,
  failedPage,
  notSetUpPage,
  readApiForm,
  readBearerKey,
} from "./browser.js";
import { argumentProblem, refused } from "./client.js";
import type { WorkspaceMcpClient } from "./client.js";
import {
  commandRequest,
  connectionCommand,
  customConnectionName,
  escapeSlack,
  ownAppConnect,
  slackToolName,
} from "./commands.js";
import { linkTtlMs } from "./crypto.js";
import type { McpCrypto } from "./crypto.js";
import type { RestClient } from "./rest.js";
import { mcpCallbackState, mcpSharedCallbackUrl, ownAppPurpose } from "./oauth.js";
import { newConnectionId, toolAnnotations } from "./store.js";
import type { McpConnection, McpStore, McpToolRow, ToolAccess } from "./store.js";

function pinnedPreset(row: McpConnection) {
  return row.preset && row.url === mcpPresets[row.preset].url ? row.preset : null;
}

const presetList = mcpPreset.options.map((preset) => "`" + preset + "`").join(", ");
/** Presets for personal data such as mail: any full member connects their own. */
const personalPresets = mcpPreset.options.filter((preset) => mcpPresets[preset].private);
const personalList = personalPresets.map((preset) => "`" + preset + "`").join(", ");

/** Whether `connect <target>` names a personal preset. */
function personalTarget(target: string) {
  const preset = findMcpPreset(target);
  return preset !== undefined && personalPresets.includes(preset);
}

type Command = z.input<typeof commandRequest>;
type ConnectAction = Extract<Command["action"], { kind: "connect" }>;
type NewConnection = Pick<McpConnection, "name" | "preset" | "url" | "visibility" | "api">;
type ConnectionOrigin = Pick<ThreadRef, "channelId" | "threadTs">;
interface CommandReply {
  readonly text: string;
  readonly acknowledgment?: string;
  /** The setup link, when the reply carries one. */
  readonly url?: string;
}

/**
 * The origin channel and thread of a connection started from the web app. Carl then sends its
 * summary by DM and returns the browser to the web app's Connections page.
 */
const webOrigin = "web";
const homeOrigin = "home";

export const webCommandRequest = z.object({
  actor: mcpActor,
  action: z.union([connectionCommand.refine(({ kind }) => kind !== "connections"), ownAppConnect]),
});
export type WebCommandRequest = z.input<typeof webCommandRequest>;
export type WebCommandResult =
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "message"; readonly text: string };

interface WebConnection {
  readonly id: string;
  readonly name: string;
  readonly preset: McpConnection["preset"];
  readonly host: string;
  readonly status: McpConnection["status"];
  readonly private: boolean;
  /** Members other than the owner and admins can only read with it. */
  readonly readOnly: boolean;
}
export interface WebConnections {
  readonly role: MemberRole;
  readonly connections: readonly WebConnection[];
  /** Presets this deployment can't sign in to, because their vendor's OAuth app isn't set. */
  readonly notSetUp: readonly McpPreset[];
  readonly ownAppRedirectUrl?: string;
}
interface TaskRole {
  readonly expires: number;
  readonly role: Promise<MemberRole>;
}

export const mcpSetupRequired =
  "Ask the operator to set CARL_AGENT_URL and MCP_TOKEN_ENCRYPTION_KEY to enable connections.";
const adminRequired = "Only a Slack workspace admin or owner can do that.";
const levelRefused =
  "Only the connection's owner or a Slack workspace admin or owner can change what other members may do.";
const missing = "I couldn't find that connection. Use `connections` to check the ID.";
const askAdmin = "This connection needs authorization. Ask an admin to reconnect it.";
const accessDenied = "MCP connections are available to full members of this Slack workspace.";
const unavailable = "The MCP server is unavailable. Ask an admin to reconnect it.";
const operationChanged =
  "The operation changed since it was approved, so Carl didn't run it. Ask for it again.";
const empty = "No tools are available for this connection.";
const oauthWindowMs = 10 * 60 * 1_000;
/** Tool lists change with vendor releases; one `tools/list` a day per connection is enough. */
const toolListTtlMs = 24 * 60 * 60 * 1_000;
const searchCandidates = 50;
const searchResults = 5;
const ambiguousConnection =
  "More than one connection matches. Use a connection ID from `connections`.";
const connectionSeparator = /\s*,\s*(?:and\s+|&\s*)?|\s*&\s*|\s+and\s+/;
const connectionWord = "[\\p{L}\\p{N}_-]+";
const useConnectionWords = new RegExp(
  `(?<![\\p{L}\\p{N}_-])use\\s+(${connectionWord}(?:(?:${connectionSeparator.source})${connectionWord})*)`,
  "giu",
);

function namedConnections(name: string, rows: readonly McpConnection[]) {
  const normalized = name.toLowerCase();
  const preset = findMcpPreset(normalized);
  return rows.filter(
    (row) =>
      row.id === normalized || row.name.toLowerCase() === normalized || row.preset === preset,
  );
}

function preferActive(rows: readonly McpConnection[]) {
  const active = rows.filter(({ status }) => status === "active");
  return active.length ? active : rows;
}

function connectionMentions(text: string, visible: readonly McpConnection[]) {
  const mentioned = new Set(selectConnections(text, visible));
  const names = new Set(scheduleClauseNames(text));
  for (const [, words = ""] of text.matchAll(useConnectionWords))
    for (const word of words.toLowerCase().split(connectionSeparator)) names.add(word);
  const byId = visible.filter(({ id }) => names.has(id));
  const excluded = new Set<string>();
  if (!mentioned.size && !byId.length) return { ids: [], ambiguous: false, excluded };

  const namesToResolve = [];
  let choseById = false;
  for (const custom of visible) {
    if (custom.preset) continue;
    const clashes = namedConnections(custom.name, visible);
    if (clashes.length < 2) continue;
    if (clashes.some(({ id }) => names.has(id))) {
      choseById = true;
      for (const { id } of clashes) if (!names.has(id)) excluded.add(id);
    } else {
      namesToResolve.push({ custom, clashes });
    }
  }
  for (const row of mentioned) if (excluded.has(row.id)) mentioned.delete(row);
  if (choseById) for (const row of byId) mentioned.add(row);
  for (const { custom, clashes } of namesToResolve) {
    const candidates = clashes.filter(({ id }) => !excluded.has(id));
    if (candidates.length < 2 || !candidates.some((row) => mentioned.has(row))) continue;
    const sharedName =
      mentioned.has(custom) || (findMcpPreset(custom.name) && mentionsMcpAlias(text, custom.name));
    const matches = sharedName
      ? preferActive(candidates)
      : candidates.filter((row) => mentioned.has(row));
    if (matches.length > 1) return { ambiguous: true, ids: [], excluded };
    for (const row of matches) mentioned.add(row);
    for (const row of candidates) if (!matches.includes(row)) excluded.add(row.id);
  }
  const ids = [...mentioned].filter(({ id }) => !excluded.has(id)).map(({ id }) => id);
  return { ids, ambiguous: false, excluded };
}

function reconnectNotice(id: string) {
  return `This connection needs authorization. Use \`reconnect ${id}\` in Slack for a new link.`;
}

const selection = z.object({
  actor: mcpActor,
  text: z.string().max(100_000).default(""),
  connectionIds: connectionId.array().max(24).optional(),
  taskId: taskId.optional(),
});
export type Selection = z.input<typeof selection>;

const scheduleRouteRequest = z.object({
  actor: mcpActor,
  text: z.string().max(100_000).default(""),
  /** An explicit list takes precedence over any connections named in the text. */
  connectionIds: connectionId.array().optional(),
});
export type ScheduleRouteRequest = z.input<typeof scheduleRouteRequest>;
export type RouteResult =
  | { kind: "none" }
  | { kind: "refused"; message: string }
  | { kind: "connections"; connections: readonly ScheduleConnection[] };

/** The items of a leading `use ...:` clause. Prose such as `use bullets:` has them too. */
export function scheduleClauseNames(text: string) {
  const clause = /^use\s+([^:\n]+):/i.exec(text)?.[1];
  return (
    clause
      ?.toLowerCase()
      .split(connectionSeparator)
      .map((name) => name.trim()) ?? []
  );
}

interface ScheduleConnection {
  readonly id: string;
  readonly name: string;
  readonly private: boolean;
}

export interface McpSelection {
  readonly selected: boolean;
  readonly tools: readonly McpToolSpec[];
  readonly private: boolean;
  readonly notices: readonly string[];
  readonly unavailable?: { readonly id: string; readonly message: string } | undefined;
  /** Connections the actor may use in the task. */
  readonly catalog: readonly McpCatalogEntry[];
  /** When resolving a clash narrows the catalog, search and calls stay within these IDs. */
  readonly connectionIds?: readonly string[];
}

interface Services {
  readonly baseUrl: string;
  readonly allowPrivate: boolean;
  readonly hosted: boolean;
  /** Pre-registered OAuth clients for vendors without dynamic registration. */
  readonly oauthClients: McpOAuthClients;
  readonly workspace: WorkspaceId;
  readonly audit: RecordSetting;
  readonly store: McpStore;
  readonly crypto: McpCrypto;
  readonly client: WorkspaceMcpClient;
  readonly rest: RestClient;
  readonly chat: ChatPlatform;
  readonly logger: Logger;
  readonly currentOrg: () => Promise<OrgId | undefined>;
  /** CARL_WEB_URL: where a connection started from the web app returns the browser. */
  readonly webUrl?: string | undefined;
}

/** A log-safe failure label: the error class, never its message. */
function failureReason(error: unknown) {
  return error instanceof Error ? error.name.slice(0, 40) : "unknown";
}

/**
 * A failed connect or discovery as `phase:kind`. The kind is a fixed label read from the SDK's
 * error text, so the server's own message is never logged or shown.
 */
function phaseReason(
  failure: { readonly phase: string; readonly error?: unknown },
  httpFailure?: string,
) {
  const text = typeof failure.error === "string" ? failure.error : "";
  const kind = /timed out|timeout/i.test(text)
    ? "timeout"
    : httpFailure && /error posting|http/i.test(text)
      ? httpFailure
      : /json|parse|schema|invalid_type|expected/i.test(text)
        ? "invalid_response"
        : /code generation|eval/i.test(text)
          ? "codegen"
          : text
            ? (httpFailure ?? "other")
            : httpFailure;
  return kind ? `${failure.phase}:${kind}` : failure.phase;
}

interface PolicyRow {
  readonly name: string;
  readonly policy: ToolPolicy;
}

/** "N run automatically, M ask first" for a connection's tools. */
function policyCounts(tools: readonly PolicyRow[]) {
  const count = (policy: ToolPolicy) => tools.filter((tool) => tool.policy === policy).length;
  return `${String(count("auto"))} run automatically, ${String(count("ask"))} ask first`;
}

/** Whether a REST API's tools came from an OpenAPI document. */
function isImported(tools: readonly Pick<McpToolRow, "annotations">[]) {
  return tools.some(({ annotations }) => {
    const target = restTarget(annotations);
    return target !== undefined && !("generic" in target);
  });
}

function apiSummary(row: McpConnection, tools: readonly (PolicyRow & McpToolRow)[], skipped = 0) {
  const name = escapeSlack(row.name);
  const operations = isImported(tools)
    ? `Carl can call ${String(tools.length)} operations from its OpenAPI document` +
      (skipped ? `, and left out ${String(skipped)} it can't use. ` : ". ")
    : "Carl has no OpenAPI document for it, so it writes the requests itself. ";
  const reads = row.api?.askReads
    ? "Carl asks before every request."
    : "Carl runs GET requests that only read, and asks before anything else.";
  return (
    `${name} is connected (${row.id}). Say "use ${name}" to use it. ${operations}${reads} ` +
    `Tools: ${policyCounts(tools)}. Carl hasn't tested the credential yet.`
  );
}

/** A short confirmation: what Carl can do now, not the server's whole tool list. */
function connectedSummary(row: McpConnection, tools: readonly PolicyRow[]) {
  const name = escapeSlack(row.name);
  const counts = `Tools: ${policyCounts(tools)}.`;
  if (row.preset) {
    const { capabilities, readOnly } = mcpPresets[row.preset];
    const mention = escapeSlack(presetMention(row.preset));
    if (readOnly.size === 0)
      return `${name} is connected. Mention ${mention} and Carl can ${capabilities}, asking you before each call. ${counts} ID: ${row.id}`;
    return tools.some(({ policy }) => policy === "auto")
      ? `${name} is connected. Mention ${mention} and Carl can ${capabilities}. ${counts} ID: ${row.id}`
      : `${name} is connected, but none of the tools Carl has tested were offered. ${counts} ID: ${row.id}`;
  }
  const asking = tools
    .filter(({ policy }) => policy === "ask")
    .map(({ name: tool }) => slackToolName(tool));
  const shown = asking.slice(0, 20).join(", ") + (asking.length > 20 ? ", …" : "");
  return truncateUtf8(
    `${name} is connected (${row.id}). Say "use ${name}" to use it. ${counts} ` +
      `Carl asks a member to approve each call to a tool an admin hasn't allowed. ` +
      `Admins can use \`connection ${row.id} allow|deny|ask <tool>\`.` +
      (asking.length ? ` Ask first: ${shown}` : ""),
    4_000,
  );
}

/** The tools that ask again because a new sign-in dropped an admin's override. */
function askingAgain(tools: readonly PolicyRow[], reset: readonly string[]) {
  return tools.filter(({ name, policy }) => policy === "ask" && reset.includes(name));
}

function resetNotice(tools: readonly PolicyRow[], reset: readonly string[]) {
  const asking = askingAgain(tools, reset);
  if (!asking.length) return "";
  const names = asking.slice(0, 20).map(({ name }) => slackToolName(name));
  const more = asking.length > names.length ? ", …" : "";
  return `\nAfter this new sign-in, these tools ask again: ${names.join(", ")}${more}`;
}

/** A tool whose annotations don't parse is treated as destructive: it can ask, never run alone. */
function toolHints(annotations: string) {
  try {
    const { destructiveHint, readOnlyHint } = toolAnnotations.parse(JSON.parse(annotations));
    return { destructiveHint: destructiveHint === true, readOnlyHint: readOnlyHint === true };
  } catch {
    return { destructiveHint: true, readOnlyHint: false };
  }
}

const withoutSlash = (url: URL) => (url.origin + url.pathname).replace(/\/$/, "");

export class WorkspaceMcp {
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly taskRoles = new Map<string, TaskRole>();
  /** Connections a search found with tool lists older than a day, for `refreshStale`. */
  private readonly stale = new Set<string>();

  constructor(private readonly services: Services) {}

  private async inLane<Result>(name: string, job: () => Promise<Result>): Promise<Result> {
    const key = name.toLowerCase();
    const result = (this.lanes.get(key) ?? Promise.resolve()).then(job);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.lanes.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.lanes.get(key) === tail) this.lanes.delete(key);
    }
  }

  /**
   * For App Home. Others' private connections, personal presets included, show to admins only,
   * without a name.
   */
  homeConnections(org: OrgId | undefined, member: MemberId, admin: boolean) {
    return this.store
      .list()
      .filter((row) => this.belongs(row, org))
      .flatMap((row) => {
        const status = row.status.replace("_", " ");
        if (row.visibility === "workspace" || row.owner_member_id === member) {
          const level = row.read_only ? " · read only for members" : "";
          return [{ name: row.name, preset: row.preset, status: status + level }];
        }
        return admin ? [{ name: "Private connection", status }] : [];
      });
  }

  /**
   * For the web app's Connections page: this org's workspace connections and the actor's own
   * private ones. Nothing for someone who isn't a full member of the Slack workspace.
   */
  async webConnections(raw: McpActor): Promise<WebConnections> {
    const actor = mcpActor.parse(raw);
    const notSetUp = mcpPreset.options.filter((preset) =>
      presetNotSetUp(preset, this.services.oauthClients),
    );
    if (!(await this.orgMatches(actor.orgId)))
      return { role: "ineligible", connections: [], notSetUp };
    const role = await this.role(actor);
    if (role === "ineligible") return { role, connections: [], notSetUp: [] };
    const connections = this.visible(actor).map((row) => ({
      id: row.id,
      name: row.name,
      preset: row.preset,
      host: new URL(row.url).host,
      status: row.status,
      private: row.visibility === "private",
      readOnly: row.read_only,
    }));
    return {
      role,
      connections,
      notSetUp,
      ...(role === "admin" && { ownAppRedirectUrl: mcpSharedCallbackUrl(this.services.baseUrl) }),
    };
  }

  async webDetail(raw: McpActor, rawId: string) {
    const actor = mcpActor.parse(raw);
    const id = connectionId.parse(rawId);
    if (!(await this.orgMatches(actor.orgId))) return { role: "ineligible" as const };
    const role = await this.role(actor);
    if (role === "ineligible") return { role };
    const row = this.visible(actor).find((candidate) => candidate.id === id);
    if (!row) return { role };
    return {
      role,
      connection: {
        id,
        name: row.name,
        host: new URL(row.url).host,
        status: row.status,
        private: row.visibility === "private",
        readOnly: row.read_only,
        ...(this.setsLevel(row, actor, role) && { setsLevel: true }),
        ...(role === "admin" && this.store.credential(id, "oauth-app") && { ownAppSaved: true }),
        tools: this.toolsFor(row).map(({ name, policy, alwaysAllowed }) => ({
          name,
          policy,
          ...(alwaysAllowed && { alwaysAllowed }),
        })),
      },
    };
  }

  /** Manage a connection from the dashboard or start an OAuth app connection from App Home. */
  async formCommand(raw: WebCommandRequest, source: "web" | "home"): Promise<WebCommandResult> {
    const parsed = webCommandRequest.safeParse(raw);
    if (!parsed.success) return { kind: "message", text: "That change isn't available here." };
    const { actor, action } = parsed.data;
    const ref = { channelId: source === "web" ? webOrigin : homeOrigin, threadTs: source };
    let reply: CommandReply;
    if (action.kind === "connect-own-app") {
      if (!(await this.orgMatches(actor.orgId))) return { kind: "message", text: missing };
      if ((await this.role(actor)) !== "admin") return { kind: "message", text: adminRequired };
      reply = await this.startConnection(action, actor, ref, action.app);
    } else if (source === "web") {
      reply = await this.executeCommand({ action, actor, ...ref });
    } else {
      return { kind: "message", text: "That change isn't available here." };
    }
    return reply.url ? { kind: "redirect", url: reply.url } : { kind: "message", text: reply.text };
  }

  /** The web app's Connections page with an outcome, for connections started there. */
  private toWeb(row: McpConnection, outcome: "connected" | "failed", reference?: string) {
    const { webUrl } = this.services;
    if (row.origin_channel !== webOrigin || !webUrl) return undefined;
    const url = new URL("/app/connections", webUrl);
    url.searchParams.set("team", row.workspace_id);
    url.searchParams.set(outcome, row.id);
    if (reference) url.searchParams.set("reference", reference);
    return new Response(null, {
      status: 302,
      headers: {
        location: url.href,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  private withConnection<Result>(id: string, job: () => Promise<Result>) {
    return this.inLane(this.store.get(id)?.name ?? id, job);
  }

  private get store() {
    return this.services.store;
  }

  connectionName(id: string, org?: OrgId) {
    const row = this.store.get(id);
    return row && this.belongs(row, org) ? row.name : undefined;
  }

  isPrivateConnection(id: string, org?: OrgId) {
    const row = this.store.get(id);
    return row !== undefined && this.belongs(row, org) && row.visibility === "private";
  }

  private belongs(row: McpConnection, org?: OrgId) {
    return row.workspace_id === this.services.workspace && row.org_id === (org ?? null);
  }

  private owns(row: McpConnection, actor: McpActor) {
    return row.visibility === "private" && row.owner_member_id === actor.memberId;
  }

  /** Only a shared connection has a level, set by its owner or an admin. */
  private setsLevel(row: McpConnection, actor: McpActor, role: MemberRole) {
    if (row.visibility !== "workspace" || role === "ineligible") return false;
    return role === "admin" || row.owner_member_id === actor.memberId;
  }

  private role(actor: McpActor, id?: TaskId): Promise<MemberRole> {
    const lookup = async () => {
      const role = await this.services.chat.memberRole?.(this.services.workspace, actor.memberId);
      return role === "lookup_failed" ? "ineligible" : (role ?? "ineligible");
    };
    if (!id) return lookup();
    const now = Date.now();
    const key = JSON.stringify([id, actor.memberId, actor.orgId]);
    const cached = this.taskRoles.get(key);
    if (cached && cached.expires > now) return cached.role;
    for (const [entry, value] of this.taskRoles) {
      if (value.expires <= now) this.taskRoles.delete(entry);
    }
    const first = this.taskRoles.keys().next().value;
    if (this.taskRoles.size >= 256 && first !== undefined) this.taskRoles.delete(first);
    const role = lookup();
    this.taskRoles.set(key, { role, expires: now + 5 * 60_000 });
    return role;
  }

  private async orgMatches(org?: OrgId) {
    try {
      return (await this.services.currentOrg()) === org;
    } catch {
      return false;
    }
  }

  private resolveConnectionForUse(id: string, actor: McpActor, role: MemberRole) {
    const row = this.store.get(id);
    if (
      !row ||
      !this.belongs(row, actor.orgId) ||
      (row.visibility === "private" && !this.owns(row, actor))
    ) {
      return { row: undefined, code: "not_found", message: missing };
    }
    if (role === "ineligible") return { row: undefined, code: "forbidden", message: accessDenied };
    switch (row.status) {
      case "active":
        return { row, code: "active", message: "" };
      case "needs_auth":
        return { row, code: "needs_auth", message: askAdmin };
      case "disabled":
        return { row, code: "disabled", message: "This connection is disabled." };
      case "pending":
        return { row, code: "pending", message: "This connection is waiting for setup in Slack." };
      case "failed":
        return { row, code: "failed", message: unavailable };
    }
  }

  private useNotice(
    { row, code, message }: ReturnType<WorkspaceMcp["resolveConnectionForUse"]>,
    actor: McpActor,
    role: MemberRole,
  ) {
    return code === "needs_auth" && row && (this.owns(row, actor) || role === "admin")
      ? reconnectNotice(row.id)
      : message;
  }

  async scheduleRoute(raw: ScheduleRouteRequest): Promise<RouteResult> {
    const { actor, text, connectionIds } = scheduleRouteRequest.parse(raw);
    if (!(await this.orgMatches(actor.orgId)))
      return connectionIds?.length ? { kind: "refused", message: missing } : { kind: "none" };
    const route = connectionIds ?? this.namedScheduleConnectionIds(text, actor);
    if (typeof route === "string") return { kind: "refused", message: route };
    const ids = new Set(route);
    if (!ids.size) return { kind: "none" };
    if (ids.size > scheduleConnectionLimit)
      return {
        kind: "refused",
        message: `A schedule can use up to ${String(scheduleConnectionLimit)} connections.`,
      };
    const role = await this.role(actor);
    if (role === "ineligible") return { kind: "refused", message: accessDenied };
    const connections: ScheduleConnection[] = [];
    for (const id of ids) {
      const resolved = this.resolveConnectionForUse(id, actor, role);
      const { row, code } = resolved;
      if (!row || code !== "active") {
        const label = row ? escapeSlack(row.name) : `\`${id}\``;
        return {
          kind: "refused",
          message: `Can't use ${label}. ${this.useNotice(resolved, actor, role)}`,
        };
      }
      connections.push({ id, name: row.name, private: row.visibility === "private" });
    }
    return { kind: "connections", connections };
  }

  private namedScheduleConnectionIds(text: string, actor: McpActor) {
    const visible = this.visible(actor);
    const mentioned = connectionMentions(text, visible);
    if (mentioned.ambiguous) return ambiguousConnection;
    const available = visible.filter(({ id }) => !mentioned.excluded.has(id));
    const named = scheduleClauseNames(text).map((name) => {
      const preset = findMcpPreset(name);
      const rows = preferActive(namedConnections(name, available));
      return { name, preset, rows };
    });
    if (named.some(({ rows }) => rows.length > 1)) return ambiguousConnection;
    // A clause that names nothing Carl knows is part of the prompt.
    if (!named.some(({ preset, rows }) => preset ?? rows.length)) return mentioned.ids;
    const unknown = named.find(({ rows }) => !rows.length);
    if (unknown)
      return `I couldn't find the ${escapeSlack(unknown.name)} connection. Use \`connections\` to see what's available.`;
    return [...named.flatMap(({ rows }) => rows.map(({ id }) => id)), ...mentioned.ids];
  }

  command(raw: Command) {
    return this.executeCommand(commandRequest.parse(raw));
  }

  private async executeCommand({
    action,
    actor,
    channelId,
    threadTs,
  }: z.output<typeof commandRequest>): Promise<CommandReply> {
    if (!(await this.orgMatches(actor.orgId))) return { text: missing };
    const role = await this.role(actor);
    if (channelId === webOrigin && role === "ineligible") return { text: accessDenied };
    const admin = role === "admin";
    const ref = { channelId, threadTs };
    if (action.kind === "connections") {
      return role === "ineligible" ? { text: accessDenied } : this.listConnections(actor, admin);
    }
    if (action.kind === "connect-api")
      return admin ? this.startApi(action, actor, ref) : { text: adminRequired };
    if (action.kind === "connect") {
      // Any full member connects a personal preset for themselves. Everything else is an admin's.
      if (admin || (role === "member" && personalTarget(action.target)))
        return this.startConnection(action, actor, ref);
      return {
        text: role === "ineligible" && personalTarget(action.target) ? accessDenied : adminRequired,
      };
    }

    return this.withConnection(action.id, async () => {
      const row = this.store.get(action.id);
      if (!row || !this.belongs(row, actor.orgId)) return { text: missing };
      const owner = role !== "ineligible" && this.owns(row, actor);
      if (channelId === webOrigin && row.visibility === "private" && !owner)
        return { text: missing };
      if (action.kind === "reconnect") {
        if (row.visibility === "private" ? !owner : !admin)
          return {
            text:
              row.visibility === "private"
                ? "Only the connection owner can reconnect it."
                : adminRequired,
          };
        return this.reissue(row, actor.memberId, ref);
      }
      if (action.kind === "disconnect" && (admin || owner)) {
        this.store.state(row, "disabled");
        await this.services.client.remove(row);
        this.store.delete(row.id);
        this.auditConnection(row, actor.memberId, "removed");
        return {
          text: `Disconnected ${escapeSlack(row.name)}.`,
          acknowledgment: "I sent you a direct message.",
        };
      }
      if (action.kind === "members") {
        if (!this.setsLevel(row, actor, role)) return { text: levelRefused };
        return this.setLevel(row, action.level === "read", actor);
      }
      if (!admin) return { text: adminRequired };
      return this.manage(row, action, actor);
    });
  }

  private listConnections(actor: McpActor, admin: boolean) {
    const rows = this.store.list().filter((row) => this.belongs(row, actor.orgId));
    const privateDetails = rows.some(
      (row) => row.visibility === "private" && (admin || this.owns(row, actor)),
    );
    const output = rows.flatMap((row) => {
      if (row.visibility === "private" && !this.owns(row, actor)) {
        return admin ? [`${row.id} · private`] : [];
      }
      const access =
        row.visibility === "private"
          ? `private, owner ${escapeSlack(row.owner_member_id)}`
          : row.read_only
            ? "workspace, read only for members"
            : "workspace";
      const tools = this.toolsFor(row);
      const grants = tools
        .filter(({ alwaysAllowed }) => alwaysAllowed)
        .map(({ name }) => slackToolName(name));
      const always = grants.length ? ` · Always allow: ${grants.join(", ")}` : "";
      return [
        `${row.id} · ${escapeSlack(row.name)} · ${escapeSlack(new URL(row.url).host)} · ${access} · ${row.status} · ${policyCounts(tools)}${always}`,
      ];
    });
    const text = output.length
      ? truncateUtf8(output.join("\n"), 12_000)
      : `You have no connections. Connect your own with \`connect <preset>\` and one of: ${personalList}. ` +
        `Ask an admin to connect one of: ${presetList}.`;
    return privateDetails
      ? { text, acknowledgment: "I sent your connection list in a direct message." }
      : { text };
  }

  private async startApi(
    { target, name: alias, private: isPrivate }: Omit<ConnectAction, "kind">,
    actor: McpActor,
    ref: ConnectionOrigin,
  ): Promise<CommandReply> {
    let url: URL;
    try {
      url = checkOutboundUrl(target, { allowPrivate: this.services.allowPrivate });
    } catch {
      return { text: "Use the API's public HTTPS base URL, such as `https://api.example.com/v1`." };
    }
    if (url.search || url.hash)
      return { text: "Use a base URL without a query or fragment. Enter API keys in the browser." };
    const [first = ""] = url.hostname.replace(/^(?:api|rest|www)\./, "").split(".");
    const name = customConnectionName(alias ?? first);
    if (!name) return { text: "Choose a distinct name with `connect api <base URL> as <name>`." };
    const visibility = isPrivate ? "private" : "workspace";
    const api = { credential: null, askReads: false };
    return this.inLane(name, () =>
      this.saveConnection({ name, preset: null, url: url.href, visibility, api }, actor, ref),
    );
  }

  private async startConnection(
    { target, name: alias, private: isPrivate }: Omit<ConnectAction, "kind">,
    actor: McpActor,
    ref: ConnectionOrigin,
    app?: McpOwnApp,
  ): Promise<CommandReply> {
    const preset = findMcpPreset(target);
    const candidate = preset ? mcpPresets[preset].url : target;
    let url: URL;
    try {
      url = checkOutboundUrl(candidate, { allowPrivate: this.services.allowPrivate });
    } catch {
      return { text: `Use a public HTTPS MCP endpoint or one of these presets: ${presetList}.` };
    }
    // The official endpoint and its preset use the same verified policy.
    const matching =
      preset ??
      mcpPreset.options.find((name) => {
        const endpoint = new URL(mcpPresets[name].url);
        if (url.search || url.hash) return endpoint.href === url.href;
        // A bare endpoint also selects a preset whose URL adds a fixed query.
        return withoutSlash(endpoint) === withoutSlash(url);
      });
    // Only a preset's fixed query is allowed. Custom URLs could contain credentials.
    if (!matching && (url.search || url.hash))
      return {
        text: "Use an endpoint URL without a query or fragment. Enter API keys in the browser.",
      };
    const definition = matching && mcpPresets[matching];
    if (definition && app) return { text: "Use your own OAuth app with a custom MCP endpoint." };
    if (matching && alias) return { text: `Use \`connect ${matching}\` for this endpoint.` };
    const notSetUp = matching && presetNotSetUp(matching, this.services.oauthClients);
    if (notSetUp) return { text: notSetUp };
    const hostname = url.hostname.replace(/^mcp\./, "");
    const name =
      definition?.name ?? customConnectionName(alias ?? hostname.split(".")[0] ?? hostname);
    if (app && !isPrivate) {
      const matches = (row: McpConnection) =>
        this.belongs(row, actor.orgId) &&
        row.visibility === "workspace" &&
        row.url === url.href &&
        !row.api &&
        (row.status === "failed" || row.status === "pending");
      const candidates = this.store.list().filter(matches);
      const retry = candidates.find((row) => row.name === name) ?? candidates[0];
      if (retry) {
        const reply = await this.withConnection(retry.id, async () => {
          const row = this.store.get(retry.id);
          if (row && matches(row)) return this.replaceOwnApp(row, actor, ref, app);
        });
        if (reply) return reply;
      }
    }
    if (!name) return { text: "Choose a distinct connection name with `connect <URL> as <name>`." };
    return this.inLane(name, () =>
      this.saveConnection(
        {
          name,
          preset: matching ?? null,
          url: definition?.url ?? url.href,
          visibility: isPrivate || definition?.private ? "private" : "workspace",
          api: null,
        },
        actor,
        ref,
        app,
      ),
    );
  }

  /** Runs in the connection name's lane, also used by `withConnection`. */
  private async saveConnection(
    connection: NewConnection,
    actor: McpActor,
    ref: ConnectionOrigin,
    app?: McpOwnApp,
  ): Promise<CommandReply> {
    if (!(await this.orgMatches(actor.orgId))) return { text: missing };
    const { name, preset, url, visibility, api } = connection;
    // Within presets or custom connections, a private name is unique per owner and a workspace
    // name is unique across the workspace. Older custom names can overlap with a newer preset.
    const clashing = this.store
      .list()
      .filter(
        (row) =>
          (row.preset === null) === (preset === null) &&
          row.name.toLowerCase() === name.toLowerCase() &&
          (visibility === "workspace" ||
            row.visibility === "workspace" ||
            row.owner_member_id === actor.memberId),
      );
    const current = clashing.filter((row) => this.belongs(row, actor.orgId));
    const existing =
      current.find((row) => row.visibility === "workspace" || this.owns(row, actor)) ?? current[0];
    if (existing) {
      if (existing.visibility === "private" && !this.owns(existing, actor)) {
        return { text: "That connection name is already in use." };
      }
      if (existing.url !== url || (existing.api === null) !== (api === null)) {
        return {
          text: `The name ${escapeSlack(name)} is already in use. Choose a different name with \`as <name>\`.`,
        };
      }
      if (existing.visibility !== visibility) {
        return {
          text: `This connection is already set to ${existing.visibility}. Use \`connections\` to find it.`,
          acknowledgment: "I sent you a direct message.",
        };
      }
      if (app && ["pending", "needs_auth", "failed"].includes(existing.status)) {
        return this.replaceOwnApp(existing, actor, ref, app);
      }
      return this.reissue(existing, actor.memberId, ref);
    }

    for (const stale of clashing) {
      // The workspace was installed into a new hosted org. Remove the old grant.
      this.store.state(stale, "disabled");
      await this.services.client.remove(stale);
      this.store.delete(stale.id);
    }
    let id = newConnectionId();
    while (this.store.get(id)) id = newConnectionId();
    const row: McpConnection = {
      id,
      workspace_id: this.services.workspace,
      org_id: actor.orgId ?? null,
      ...connection,
      auth: api ? "none" : preset ? mcpPresets[preset].auth : "oauth",
      owner_member_id: actor.memberId,
      status: "pending",
      read_only: false,
      sdk_server_id: id,
      origin_channel: ref.channelId,
      origin_thread_ts: ref.threadTs,
    };
    const sealed = app && (await this.sealApp(row, app));
    if (app && !(await this.orgMatches(actor.orgId))) return { text: missing };
    this.store.create(row, sealed);
    this.auditConnection(row, actor.memberId, "added");
    return this.issueLink(row, actor.memberId);
  }

  private async replaceOwnApp(
    row: McpConnection,
    actor: McpActor,
    ref: ConnectionOrigin,
    app: McpOwnApp,
  ): Promise<CommandReply> {
    if (!(await this.orgMatches(actor.orgId))) return { text: missing };
    const sealed = await this.sealApp(row, app);
    await this.services.client.remove(row);
    if (!(await this.orgMatches(actor.orgId))) return { text: missing };
    this.store.replaceOwnApp(
      {
        ...row,
        owner_member_id: actor.memberId,
        origin_channel: ref.channelId,
        origin_thread_ts: ref.threadTs,
      },
      sealed,
    );
    this.auditConnection(row, actor.memberId, "changed");
    return this.issueLink(row, actor.memberId);
  }

  private sealApp(row: McpConnection, app: McpOwnApp) {
    return this.services.crypto.seal(
      row.workspace_id,
      row.id,
      ownAppPurpose(row.org_id),
      JSON.stringify(app),
    );
  }

  private setLevel(row: McpConnection, readOnly: boolean, actor: McpActor) {
    if (row.read_only !== readOnly) {
      this.store.setReadOnly(row, readOnly);
      this.auditConnection(row, actor.memberId, readOnly ? "read_only" : "read_write");
    }
    const name = escapeSlack(row.name);
    return {
      text: readOnly
        ? `Other members can now only read with ${name}. Its owner and workspace admins can still make changes.`
        : `Other members can now read and make changes with ${name}.`,
      acknowledgment: "I sent you a direct message.",
    };
  }

  private async manage(
    row: McpConnection,
    action: Extract<Command["action"], { id: string }>,
    actor: McpActor,
  ): Promise<CommandReply> {
    const notice = (text: string) => ({ text, acknowledgment: "I sent you a direct message." });
    switch (action.kind) {
      case "disable":
        this.store.state(row, "disabled");
        if (row.status !== "disabled") this.auditConnection(row, actor.memberId, "disabled");
        await this.services.client.close(row);
        return notice(`Disabled ${escapeSlack(row.name)}.`);
      case "enable":
        if (row.status !== "disabled") return notice(`${escapeSlack(row.name)} is ${row.status}.`);
        try {
          if (
            row.api
              ? this.store.credential(row.id, "rest-api") !== undefined
              : (row.auth !== "bearer" || this.store.credential(row.id, "bearer")) &&
                (await this.services.client.connect(row)).state === "ready"
          ) {
            this.store.state(row, "active");
            this.auditConnection(row, actor.memberId, "enabled");
            return notice(`Enabled ${escapeSlack(row.name)}.`);
          }
        } catch {
          // Reconnect links keep authorization details in the browser flow.
        }
        this.store.state(row, "needs_auth");
        if (row.visibility === "private" && !this.owns(row, actor)) {
          return notice("The connection needs authorization. Its owner can reconnect it.");
        }
        return notice(reconnectNotice(row.id));
      case "allow":
      case "deny":
      case "ask": {
        const tool = this.store.tools(row.id).find(({ name }) => name === action.tool);
        if (!tool) return notice("This server did not advertise that tool.");
        const allowed = action.kind === "allow";
        // An allow means "safe to run unattended", which a destructive tool never is.
        if (allowed && (!tool.input_schema || toolHints(tool.annotations).destructiveHint)) {
          return notice("Carl refuses tools marked destructive or missing a usable input schema.");
        }
        if (action.kind === "ask") this.store.clearToolAccess(row.id, tool.name);
        else this.store.setToolAccess(row.id, tool.name, actor.memberId, action.kind);
        const policy =
          action.kind === "ask" ? this.policy(row, tool, new Map()) : allowed ? "auto" : "off";
        const policyReason =
          action.kind === "ask" && policy === "auto" && !row.api
            ? "now runs without asking, because it is a curated read tool"
            : undefined;
        this.services.audit(actor.orgId, actor.memberId, {
          kind: "tool_policy",
          connection: this.auditConnectionRef(row),
          tool: auditToolName(tool.name),
          policy,
          ...(policyReason && { policyReason }),
        });
        if (action.kind === "ask") {
          const result =
            policyReason ??
            (policy === "auto"
              ? "now runs without asking, because it is a GET request"
              : policy === "off"
                ? "is now off"
                : "now asks before running");
          return notice(`${slackToolName(tool.name)} ${result}.`);
        }
        return notice(`${allowed ? "Allowed" : "Denied"} ${slackToolName(tool.name)}.`);
      }
      default:
        return { text: adminRequired };
    }
  }

  private auditConnectionRef(row: McpConnection) {
    return { id: row.id, preset: row.visibility === "workspace" ? row.preset : null };
  }

  /** How the audit trail names a connection: a private one by its ID alone. */
  auditConnectionFor(id: string, org: OrgId | undefined) {
    const row = this.store.get(id);
    return row && this.belongs(row, org) ? this.auditConnectionRef(row) : { id, preset: null };
  }

  private auditConnection(
    row: McpConnection,
    actor: MemberId,
    action: Extract<AuditSetting, { kind: "connection" }>["action"],
  ) {
    this.services.audit(row.org_id ?? undefined, actor, {
      kind: "connection",
      action,
      connection: this.auditConnectionRef(row),
    });
  }

  /**
   * Audits new credentials on a connection that had signed in before, which its cached tools show.
   * The member is the one who asked for the link: anyone it was forwarded to could have used it.
   */
  private auditReconnect(
    row: McpConnection,
    requestedBy: MemberId | null | undefined,
    reset: readonly string[],
  ) {
    const tools = this.toolsFor(row);
    if (!requestedBy || !tools.length) return;
    const names = askingAgain(tools, reset).flatMap(({ name }) => auditToolName(name) ?? []);
    this.services.audit(row.org_id ?? undefined, requestedBy, {
      kind: "connection",
      action: "reconnected",
      connection: this.auditConnectionRef(row),
      ...(names.length && { reset: { tools: names.slice(0, 20), count: names.length } }),
    });
  }

  private reissue(row: McpConnection, member: MemberId, ref: ConnectionOrigin) {
    if (row.status === "active" || row.status === "disabled") {
      return {
        text: `${escapeSlack(row.name)} is ${row.status}. Use \`connections\` to check its status.`,
        acknowledgment: "I sent you a direct message.",
      };
    }
    return this.issueLink(row, member, ref);
  }

  private async issueLink(row: McpConnection, member: MemberId, ref?: ConnectionOrigin) {
    const nonce = crypto.randomUUID();
    const token = await this.services.crypto.sign({
      workspaceId: row.workspace_id,
      connectionId: row.id,
      nonce,
      expires: Date.now() + linkTtlMs,
      requestedBy: member,
    });
    if (ref) this.store.updateOrigin(row, ref.channelId, ref.threadTs);
    this.store.issueLink(row.id, nonce);
    const url = new URL(`/mcp/connect/${token}`, this.services.baseUrl).href;
    return {
      url,
      text: `<${url}|Connect ${escapeSlack(row.name).replaceAll("|", " ")}> in the browser. This link expires in 15 minutes.`,
      acknowledgment: "I sent you a setup link in a direct message.",
    };
  }

  async select(raw: Selection): Promise<McpSelection> {
    const { actor, text, connectionIds, taskId } = selection.parse(raw);
    const result = {
      selected: false,
      tools: new Array<McpToolSpec>(),
      private: false,
      notices: new Array<string>(),
      catalog: new Array<McpCatalogEntry>(),
    };
    if (!(await this.orgMatches(actor.orgId))) return result;
    const visible = this.visible(actor);
    const mentioned = connectionIds ? undefined : connectionMentions(text, visible);
    const ids = connectionIds ?? mentioned?.ids ?? [];
    result.selected = ids.length > 0 || mentioned?.ambiguous === true;
    if (!result.selected && !visible.some(({ status }) => status === "active")) return result;
    const role = await this.role(actor, taskId);
    const available = visible.filter(({ id }) => !mentioned?.excluded.has(id));
    result.catalog.push(...this.catalog(this.usable(available, actor, role), actor, role));
    if (!result.selected) return result;
    if (role === "ineligible") {
      result.notices.push(accessDenied);
      return result;
    }
    if (mentioned?.ambiguous) {
      result.notices.push(ambiguousConnection);
      return result;
    }
    let unavailableConnection: McpSelection["unavailable"];
    for (const id of new Set(ids)) {
      const resolved = this.resolveConnectionForUse(id, actor, role);
      const { row, code } = resolved;
      if (row?.visibility === "private") result.private = true;
      if (!row || code !== "active") {
        const message = this.useNotice(resolved, actor, role);
        result.notices.push(message);
        unavailableConnection ??= {
          id,
          message: row ? `${row.name} is unavailable. ${message}` : message,
        };
      } else {
        // The preset's curated order first, then Auto tools, then Ask tools. Off tools never.
        const curated = row.preset ? [...mcpPresets[row.preset].readOnly] : [];
        const rank = ({ name, policy }: PolicyRow) => {
          const index = curated.indexOf(name);
          return index >= 0 ? index : curated.length + (policy === "auto" ? 0 : 1);
        };
        for (const tool of this.toolsFor(row).sort((a, b) => rank(a) - rank(b))) {
          if (tool.policy === "off") continue;
          result.tools.push({
            connectionId: id,
            connectionName: row.name,
            name: tool.name,
            description: tool.description,
            inputSchema: mcpInputSchema.parse(JSON.parse(tool.input_schema)),
            policy: tool.policy,
          });
        }
      }
    }
    if (!result.tools.length && !result.notices.length) result.notices.push(empty);
    return {
      ...result,
      unavailable: unavailableConnection,
      ...(mentioned?.excluded.size && { connectionIds: available.map(({ id }) => id) }),
    };
  }

  /** This org's workspace connections and the actor's own private ones, in any state. */
  private visible(actor: McpActor) {
    return this.store
      .list()
      .filter(
        (row) =>
          this.belongs(row, actor.orgId) &&
          (row.visibility === "workspace" || this.owns(row, actor)),
      );
  }

  /** The active connections among these that the actor may use. */
  private usable(rows: readonly McpConnection[], actor: McpActor, role: MemberRole) {
    return rows.flatMap((candidate) => {
      const { row, code } = this.resolveConnectionForUse(candidate.id, actor, role);
      return row && code === "active" ? [row] : [];
    });
  }

  /** Usable connections with at least one tool that isn't Off, described without server text. */
  private catalog(
    rows: readonly McpConnection[],
    actor: McpActor,
    role: MemberRole,
  ): McpCatalogEntry[] {
    return rows.flatMap((row) => {
      if (this.toolsFor(row).every(({ policy }) => policy === "off")) return [];
      const summary = row.preset
        ? mcpPresets[row.preset].capabilities
        : row.api
          ? `a REST API; ${row.api.askReads ? "every call needs" : "calls that change data need"} a member's approval`
          : "a custom connection; most calls need a member's approval";
      const isPrivate = row.visibility === "private";
      return [
        {
          connectionId: row.id,
          name: row.name,
          summary: this.readsOnly(row, actor, role)
            ? `${summary}; read only for this member, so don't try to change anything`
            : summary,
          private: isPrivate,
          ...(row.preset && { preset: row.preset }),
        },
      ];
    });
  }

  /**
   * The best tools for a query across the connections the actor may use, Ask tools marked and Off
   * tools left out. Never waits on the network: a connection whose tool list is over a day old is
   * noted for `refreshStale`.
   */
  async search(raw: McpSearchRequest): Promise<McpSearchResult> {
    const { actor, taskId: task, query, connection, connectionIds } = mcpSearchRequest.parse(raw);
    if (!(await this.orgMatches(actor.orgId))) return { ok: false, message: missing };
    const role = await this.role(actor, task);
    if (role === "ineligible") return { ok: false, message: accessDenied };
    const visible = this.visible(actor).filter(
      ({ id }) => !connectionIds || connectionIds.includes(id),
    );
    let rows = this.usable(visible, actor, role);
    if (connection) {
      const matches = preferActive(namedConnections(connection, visible));
      if (matches.length > 1) return { ok: false, message: ambiguousConnection };
      const named = rows.filter((row) => matches.some(({ id }) => row.id === id));
      if (!named.length) {
        const names = rows.map(({ name }) => name).join(", ") || "none";
        return {
          ok: false,
          message: `No usable connection has that name. Connections: ${names}. Search again with one of these, or without connection.`,
        };
      }
      rows = named;
    }
    const ids = rows.map(({ id }) => id);
    // A REST API's tools come from the document given at setup, so only MCP servers go stale.
    const servers = rows.filter(({ api }) => !api).map(({ id }) => id);
    for (const id of this.store.discoveredBefore(servers, Date.now() - toolListTtlMs))
      this.stale.add(id);
    const connections = new Map(
      rows.map((row) => [row.id, { row, access: this.store.toolAccess(row.id) }]),
    );
    const candidates = this.store.search(ids, query, searchCandidates);
    // The query names the API's data, which the generic request tools can't mention.
    const generic = rows.flatMap((row) => {
      const tools = row.api ? this.store.tools(row.id) : [];
      if (isImported(tools)) return [];
      const found = candidates.filter((tool) => tool.connection_id === row.id);
      return tools
        .filter(({ name }) => !found.some((tool) => tool.name === name))
        .map((tool) => ({ ...tool, connection_id: row.id }));
    });
    const matches = [...candidates, ...generic]
      .flatMap((tool) => {
        const owner = connections.get(tool.connection_id);
        if (!owner) return [];
        const policy = this.policy(owner.row, tool, owner.access);
        if (policy === "off") return [];
        return [
          {
            name: `${tool.connection_id}/${tool.name}`,
            connection: owner.row.name,
            ...(pinnedPreset(owner.row) && { pinnedPreset: true as const }),
            description: searchDescription(tool.description),
            input: compactInput(tool.input_schema),
            ...(policy === "ask" ? { approval: "required" as const } : {}),
          },
        ];
      })
      .slice(0, searchResults);
    // Counts only: the query is the member's words.
    const counts = {
      taskId: task,
      connections: rows.length,
      candidates: candidates.length,
      results: matches.length,
    };
    this.services.logger.info("mcp.search", counts);
    if (!matches.length) this.services.logger.info("mcp.search.empty", counts);
    return { ok: true, matches };
  }

  /** Lists tools again for connections a search found stale. A failure keeps the old rows. */
  async refreshStale() {
    const ids = [...this.stale];
    this.stale.clear();
    for (const id of ids) {
      await this.withConnection(id, async () => {
        const row = this.store.get(id);
        if (row?.status !== "active") return;
        let refreshed = false;
        try {
          refreshed = await this.services.client.refresh(row);
        } catch {
          // Server errors can contain credentials; the log has the connection ID only.
        }
        if (!refreshed) this.services.logger.warn("mcp.tools.refresh_failed", { connectionId: id });
      });
    }
  }

  alwaysAllowCandidate(actor: McpActor, id: string, name: string, args: McpToolRequest["args"]) {
    const { row, code } = this.resolveConnectionForUse(id, actor, "admin");
    if (!row || code !== "active") return;
    const tool = this.store.tools(id).find(({ name: candidate }) => candidate === name);
    if (!tool) return;
    const facts = this.policyTool(row, tool, this.store.toolAccess(id), args);
    if (
      !argumentProblem(tool.input_schema, args) &&
      canAlwaysAllow(facts, { preset: pinnedPreset(row) }, args)
    )
      return row;
  }

  isAlwaysAllowed(row: McpConnection, tool: string) {
    return this.store.toolAccess(row.id).get(tool) === "always";
  }

  saveAlwaysAllow(row: McpConnection, tool: string, actor: McpActor, audit: RecordSetting) {
    if (this.store.toolAccess(row.id).get(tool) === "allow") return "already_allowed";
    this.store.setToolAccess(row.id, tool, actor.memberId, "always");
    audit(actor.orgId, actor.memberId, {
      kind: "tool_policy",
      connection: this.auditConnectionRef(row),
      tool: auditToolName(tool),
      policy: "always",
    });
    return "saved";
  }

  async call(raw: McpToolRequest) {
    const parsed = mcpToolRequest.safeParse(raw);
    if (!parsed.success) return refused("invalid_request", "The MCP tool request was malformed.");
    const started = Date.now();
    const request = parsed.data;
    let result: McpToolResult;
    try {
      result = await this.withConnection(request.connectionId, () => this.executeTool(request));
    } catch {
      result = refused("upstream", "Carl couldn't reach the MCP server.");
    }
    this.services.logger.info("mcp.tool.called", {
      taskId: request.taskId,
      connectionId: request.connectionId,
      tool: request.tool,
      ok: result.ok,
      code: result.ok ? "ok" : result.code,
      durationMs: Date.now() - started,
      resultBytes: result.ok ? new TextEncoder().encode(result.text).byteLength : 0,
    });
    return result;
  }

  /** Whether this member may only read with this connection (ADR 0058). */
  private readsOnly(row: McpConnection, actor: McpActor, role: MemberRole) {
    return (
      row.read_only &&
      row.visibility === "workspace" &&
      role !== "admin" &&
      row.owner_member_id !== actor.memberId
    );
  }

  /** One cached tool's policy facts, from the admin's overrides. */
  private policyTool(
    row: McpConnection,
    tool: Pick<McpToolRow, "name" | "input_schema" | "annotations">,
    access: ReadonlyMap<string, ToolAccess>,
    args?: McpToolRequest["args"],
  ) {
    const hints = toolHints(tool.annotations);
    const target = row.api ? restTarget(tool.annotations) : undefined;
    // Carl wrote this hint itself, so unlike a server's it can make a GET run without asking.
    const restRead =
      target !== undefined &&
      hints.readOnlyHint &&
      row.api?.askReads === false &&
      !(args && argumentsNameChange(target, args));
    return {
      name: tool.name,
      ...hints,
      ...(row.api && { restRead, readOnlyHint: restRead }),
      usableSchema: tool.input_schema !== "",
      access: access.get(tool.name) ?? null,
    };
  }

  private policy(
    row: McpConnection,
    tool: Pick<McpToolRow, "name" | "input_schema" | "annotations">,
    access: ReadonlyMap<string, ToolAccess>,
  ) {
    return decideToolPolicy(
      this.policyTool(row, tool, access),
      { preset: row.preset },
      { readUntrusted: true },
    );
  }

  /** Cached tools with their policy. */
  private toolsFor(row: McpConnection) {
    const access = this.store.toolAccess(row.id);
    return this.store.tools(row.id).map((tool) => ({
      ...tool,
      policy: this.policy(row, tool, access),
      alwaysAllowed: access.get(tool.name) === "always" && tool.input_schema !== "",
    }));
  }

  /**
   * The enforcement point: Off never runs, a member with read only access and a test run call only
   * known reads, and Ask runs only a call a member approved. Arguments are checked first, so a member is never asked to approve a
   * call that can't run.
   */
  private checkTool(
    row: McpConnection,
    request: z.output<typeof mcpToolRequest>,
    role: MemberRole,
  ) {
    const tool = this.store.tools(row.id).find(({ name }) => name === request.tool);
    if (!tool) return refused("unknown_tool", "Carl refused a tool the server did not advertise.");
    const facts = this.policyTool(row, tool, this.store.toolAccess(row.id), request.args);
    const connection = { preset: facts.access === "always" ? pinnedPreset(row) : row.preset };
    const policy = decideToolPolicy(
      facts,
      connection,
      {
        readUntrusted: request.readUntrusted !== false,
        grantUntrusted: request.grantUntrusted !== false,
        outsideTrigger: request.outsideTrigger,
      },
      request.args,
    );
    if (policy === "off") return refused("tool_off", "Carl refused a tool that is turned off.");
    // Whatever an admin or a grant allows to run, only a known read is a read. A grant on a read
    // doesn't stop it being one.
    const ungranted = facts.access === "always" ? { ...facts, access: null } : facts;
    if (
      this.readsOnly(row, request.actor, role) &&
      !isKnownRead(ungranted, { preset: pinnedPreset(row) })
    ) {
      return refused(
        "read_only",
        `${row.name} is read only for this member, and this tool can make changes. Only the ` +
          "connection's owner or a workspace admin can make changes with it. Tell the member, " +
          "and don't retry.",
      );
    }
    if (request.readOnly && !isKnownRead(facts, connection)) {
      const real =
        policy === "ask"
          ? `would ask <@${request.actor.memberId}> to approve it first`
          : "would call it";
      return refused(
        "test_run",
        `Test run: Carl didn't call this tool because test runs only use read tools. A real run ${real}.`,
      );
    }
    const problem = argumentProblem(tool.input_schema, request.args);
    if (problem) return refused("invalid_arguments", problem);
    let sends: string | undefined;
    if (row.api) {
      try {
        sends = requestLine(this.apiRequest(row, tool, request.args));
      } catch (error) {
        return refused(
          "invalid_arguments",
          error instanceof ValidationError ? error.message : "Carl can't build that request.",
        );
      }
      // The member approved a method and address; a new OpenAPI document may have changed them.
      if (request.approved && request.request !== sends)
        return refused("operation_changed", operationChanged);
    }
    if (policy === "ask" && request.approved !== true)
      return {
        ...refused("approval_required", "Carl needs a member's approval to run this tool."),
        ...(sends && { request: sends }),
      };
  }

  private apiRequest(
    row: McpConnection,
    { annotations }: Pick<McpToolRow, "annotations">,
    args: z.output<typeof mcpToolRequest>["args"],
  ) {
    const target = restTarget(annotations);
    if (!row.api?.credential || !target) throw new ValidationError("This tool can't be used.");
    return restRequest(row.url, target, args, row.api.credential);
  }

  /** `checkTool` has just allowed this request. */
  private async callApi(row: McpConnection, request: z.output<typeof mcpToolRequest>) {
    const tool = this.store.tools(row.id).find(({ name }) => name === request.tool);
    if (!tool) return refused("unknown_tool", operationChanged);
    const remaining = request.deadline === undefined ? Infinity : request.deadline - Date.now();
    const built = this.apiRequest(row, tool, request.args);
    const result = await this.services.rest.call(row, built, remaining);
    return !result.ok && result.code === "needs_auth" ? this.expired(row) : result;
  }

  private async executeTool(request: z.output<typeof mcpToolRequest>) {
    if (!(await this.orgMatches(request.actor.orgId))) return refused("not_found", missing);
    const role = await this.role(request.actor, request.taskId);
    const { row, code, message } = this.resolveConnectionForUse(
      request.connectionId,
      request.actor,
      role,
    );
    if (!row || code !== "active") return refused(code, message);
    const denied = this.checkTool(row, request, role);
    if (denied) return denied;
    if (request.deadline !== undefined && Date.now() >= request.deadline) {
      return refused("timeout", "The MCP task ran out of time.");
    }
    if (row.api) return this.callApi(row, request);
    try {
      const ready = await this.services.client.ready(row);
      if (ready.state !== "ready") {
        if (this.services.client.needsAuth(row)) return this.expired(row);
        return refused("upstream", unavailable);
      }
      const remaining = request.deadline === undefined ? Infinity : request.deadline - Date.now();
      return (
        this.checkTool(row, request, role) ??
        (await this.services.client.call(row, request.tool, request.args, remaining))
      );
    } catch (error) {
      if (this.services.client.needsAuth(row, error)) return this.expired(row);
      return refused("upstream", unavailable);
    }
  }

  private expired(row: McpConnection) {
    this.store.state(row, "needs_auth", "authorization_failed");
    return refused("needs_auth", row.visibility === "private" ? reconnectNotice(row.id) : askAdmin);
  }

  async connectLink(request: Request, token: string) {
    const { crypto: cipher, workspace, baseUrl } = this.services;
    if (new URL(request.url).origin !== baseUrl) return connectLinkExpired();
    const claims = await cipher.verify(token, workspace);
    if (!claims) return connectLinkExpired();
    return this.withConnection(claims.connectionId, async () => {
      const row = this.store.get(claims.connectionId);
      if (
        !row ||
        !this.belongs(row, row.org_id ?? undefined) ||
        !(await this.orgMatches(row.org_id ?? undefined)) ||
        !["pending", "failed", "needs_auth"].includes(row.status) ||
        !this.store.checkLink(row.id, claims.nonce, false)
      )
        return connectLinkExpired();
      if (row.api) return this.apiLink(request, token, claims, row);
      const notSetUp = row.preset && presetNotSetUp(row.preset, this.services.oauthClients);
      if (notSetUp) return notSetUpPage(notSetUp);
      const form = row.preset ? mcpPresets[row.preset] : { name: row.name };
      if (row.auth === "bearer" && request.method === "GET") return bearerForm(token, form);
      if ((request.method === "POST") !== (row.auth === "bearer")) return connectLinkExpired();

      const secret = row.auth === "bearer" ? await readBearerKey(request, token) : undefined;
      if (row.auth === "bearer" && !secret) return bearerForm(token, form, true);
      if (claims.expires <= Date.now() || !this.store.checkLink(row.id, claims.nonce, true))
        return connectLinkExpired();
      let reason = "authorization";
      let reset: readonly string[] = [];
      try {
        await this.services.client.close(row);
        if (secret) {
          const sealed = await cipher.seal(workspace, row.id, "bearer", secret);
          // The new key may belong to another account at the vendor.
          reset = this.store.clearGrants(row.id);
          this.store.saveCredential(row.id, "bearer", sealed);
          this.auditReconnect(row, claims.requestedBy, reset);
        }
        const result = await this.services.client.connect(row);
        if (result.state === "ready") return await this.connected(row, { reset });
        if (result.state === "failed")
          reason = phaseReason(result, this.services.client.httpFailure(row));
        if (result.state === "authenticating" && result.authUrl && row.auth !== "bearer") {
          const authUrl = checkOutboundUrl(result.authUrl, {
            allowPrivate: this.services.allowPrivate,
          });
          const state = authUrl.searchParams.get("state");
          if (state) {
            this.store.setAuth(row, "oauth");
            const expires = Date.now() + oauthWindowMs;
            this.store.setOAuthState(row.id, state, expires, claims.requestedBy);
            return new Response(null, {
              status: 302,
              headers: {
                location: authUrl.href,
                "cache-control": "no-store",
                "referrer-policy": "no-referrer",
              },
            });
          }
        }
      } catch (error) {
        // Server and SDK errors can contain credentials. Log only the error class.
        reason = failureReason(error);
      }
      if (
        !row.preset &&
        !this.store.credential(row.id, "oauth-app") &&
        this.services.client.registrationRefused(row)
      ) {
        return this.registrationRefused(row);
      }
      return this.failed(row, reason);
    });
  }

  /** The setup form of a REST API. A problem shows the form again and keeps the link usable. */
  private async apiLink(
    request: Request,
    token: string,
    claims: {
      readonly nonce: string;
      readonly expires: number;
      readonly requestedBy?: MemberId | undefined;
    },
    row: McpConnection,
  ) {
    const { store, services } = this;
    const before = store.tools(row.id);
    const form = {
      name: row.name,
      url: row.url,
      imported: isImported(before),
      chosen: { ...row.api?.credential, askReads: row.api?.askReads ?? false },
    };
    if (request.method === "GET") return apiForm(token, form);
    const input = await readApiForm(request, token);
    if ("problem" in input) return apiForm(token, { ...form, ...input });
    const { credential, askReads } = input;
    const document = await services.rest.importDocument(input);
    if (document && !document.ok)
      return apiForm(token, {
        ...form,
        chosen: { ...credential, askReads },
        problem: `${document.error} Enter the key and the document again.`,
      });
    const sealed = await services.rest.seal(row, input.secret);
    if (
      claims.expires <= Date.now() ||
      !(await this.orgMatches(row.org_id ?? undefined)) ||
      !store.checkLink(row.id, claims.nonce, true)
    )
      return connectLinkExpired();
    // The new credential may belong to another account, as for MCP servers (ADR 0045).
    const reset = store.clearGrants(row.id);
    store.saveApi(row, { credential, askReads }, sealed);
    const saved = { ...row, api: { credential, askReads } };
    this.auditReconnect(saved, claims.requestedBy, reset);
    if (document ?? !before.length) {
      const tools = document?.tools ?? genericRestTools(row.url);
      await store.replaceTools(row.id, new Map(tools.map((tool) => [tool.name, tool])));
    }
    return this.connected(saved, { reset, skipped: document?.skipped });
  }

  callback(request: Request) {
    const url = new URL(request.url);
    const callback = mcpCallbackState(url);
    const reject = (reason: string) => callbackRejected(this.services.logger, reason, callback?.id);
    if (url.origin !== this.services.baseUrl) return reject("bad_host");
    if (!callback) return reject("bad_state_format");
    if (callback.workspace !== undefined && callback.workspace !== this.services.workspace)
      return reject("workspace_mismatch");
    return this.withConnection(callback.id, async () => {
      const row = this.store.get(callback.id);
      if (!row) return reject("unknown_connection");
      if (row.auth !== "oauth") return reject("not_oauth");
      if (
        !this.belongs(row, row.org_id ?? undefined) ||
        !(await this.orgMatches(row.org_id ?? undefined))
      )
        return reject("wrong_workspace_or_org");
      const state = this.store.takeOAuthState(row.id, callback.state);
      if (state.kind === "repeat") {
        this.services.logger.info("mcp.callback.repeat", { connectionId: row.id });
        if (state.status === "active") return this.toWeb(row, "connected") ?? connectedPage();
        const reference = `already_used:${state.lastErrorCode ?? "unknown"}`;
        return this.toWeb(row, "failed", reference) ?? failedPage(undefined, reference);
      }
      if (state.kind !== "accepted") return reject(state.kind);
      let reason = "authorization";
      try {
        // An approved sign-in may be for another account at the vendor. A cancelled one has no code.
        const reset = url.searchParams.has("code") ? this.store.clearGrants(row.id) : [];
        let authorized = false;
        let signIn;
        try {
          signIn = await this.services.client.callback(row, request);
          authorized = signIn.authorized;
        } finally {
          // A reset is recorded even when the code exchange then fails.
          if (authorized || reset.length) this.auditReconnect(row, state.requestedBy, reset);
        }
        if (!signIn.authorized) reason = `authorization:${signIn.code ?? "unknown"}`;
        const ready = signIn.authorized ? await this.services.client.ready(row) : undefined;
        if (ready?.state === "ready") return await this.connected(row, { authorized: true, reset });
        if (ready && "phase" in ready)
          reason = phaseReason(ready, this.services.client.httpFailure(row));
      } catch (error) {
        // Avoid logging provider response bodies.
        reason = failureReason(error);
      }
      return this.failed(row, reason);
    });
  }

  private failed(row: McpConnection, reason: string) {
    const auth = this.services.client.needsAuth(row);
    this.store.state(
      row,
      auth ? "needs_auth" : "failed",
      auth ? "authorization_failed" : "connect_failed",
    );
    this.services.logger.warn("mcp.connect.failed", { connectionId: row.id, auth, reason });
    return this.toWeb(row, "failed", reason) ?? failedPage(undefined, reason);
  }

  private async registrationRefused(row: McpConnection) {
    this.store.state(row, "failed", "registration_refused");
    const where = this.services.hosted
      ? "the dashboard under Connections → Add any MCP server"
      : "Carl’s App Home under Connections";
    const help = `This server refused automatic OAuth registration. Choose “Use your own OAuth app” in ${where}.`;
    if (row.origin_channel !== webOrigin && row.origin_channel !== homeOrigin) {
      try {
        await this.services.chat.postPrivateMessage?.(
          this.threadFor(row),
          row.owner_member_id,
          help,
          "",
        );
      } catch {
        this.services.logger.warn("mcp.registration.reply_failed", { connectionId: row.id });
      }
    }
    return failedPage(help);
  }

  private threadFor(row: McpConnection): ThreadRef {
    return {
      workspaceId: row.workspace_id,
      channelId: row.origin_channel,
      threadTs: row.origin_thread_ts,
    };
  }

  private async connected(
    row: McpConnection,
    {
      authorized = false,
      reset,
      skipped,
    }: { authorized?: boolean; reset: readonly string[]; skipped?: number | undefined },
  ) {
    if (!authorized && !row.preset && !row.api && !(await this.services.client.hasOAuthGrant(row)))
      this.store.setAuth(row, "none");
    this.store.state(row, "active");
    const tools = this.toolsFor(row);
    const summary =
      (row.api ? apiSummary(row, tools, skipped) : connectedSummary(row, tools)) +
      resetNotice(tools, reset);
    const ref = this.threadFor(row);
    try {
      // Form submissions have no thread, so the person who connected gets a DM.
      if (row.origin_channel === webOrigin || row.origin_channel === homeOrigin)
        await this.services.chat.postPrivateMessage?.(ref, row.owner_member_id, summary, "");
      else if (row.visibility === "private")
        await replyPrivately(
          this.services.chat,
          ref,
          row.owner_member_id,
          summary,
          "I sent the connection details in a direct message.",
        );
      else await this.services.chat.postMessage(ref, summary);
    } catch {
      this.services.logger.warn("mcp.discovery.reply_failed", { connectionId: row.id });
    }
    return this.toWeb(row, "connected") ?? connectedPage();
  }
}
