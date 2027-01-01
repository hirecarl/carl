import {
  connectionId,
  mcpPreset,
  memberId,
  orgId,
  restCredential,
  searchWords,
  toolSearchText,
  workspaceId,
} from "@carl/core";
import type { MemberId, RestToolRow } from "@carl/core";
import { z } from "zod";

/** A REST API's settings (ADR 0050). `credential` is null until the setup form is submitted. */
const restApi = z.object({
  credential: restCredential.nullable(),
  /** Its GET requests may change data, so every call asks. */
  askReads: z.boolean(),
});
export type RestApi = z.output<typeof restApi>;
const status = z.enum(["pending", "active", "needs_auth", "disabled", "failed"]);
const connectionRow = z.object({
  id: connectionId,
  workspace_id: workspaceId,
  org_id: orgId.nullable(),
  name: z.string(),
  preset: mcpPreset.nullable(),
  url: z.url(),
  auth: z.enum(["oauth", "bearer", "none"]),
  visibility: z.enum(["private", "workspace"]),
  owner_member_id: memberId,
  status,
  sdk_server_id: connectionId,
  origin_channel: z.string().min(1),
  origin_thread_ts: z.string().min(1),
  /** Set for a REST API, whose `url` is its base URL. Null for an MCP server. */
  api: z
    .string()
    .transform((value) => restApi.parse(JSON.parse(value)))
    .nullable(),
  /** Others can only read with this shared connection (ADR 0058). */
  read_only: z.int().nullable().transform(Boolean),
});
export type McpConnection = z.output<typeof connectionRow>;
/** An MCP server's row can leave `api` out. A new connection is never read only. */
type NewConnection = Omit<McpConnection, "api" | "read_only"> & Partial<Pick<McpConnection, "api">>;
export type McpStatus = z.output<typeof status>;

export const toolAnnotations = z
  .object({ destructiveHint: z.boolean().optional() })
  .catchall(z.json());

const toolRow = z.object({
  name: z.string().min(1).max(128),
  description: z.string(),
  input_schema: z.string(),
  annotations: z.string(),
}) satisfies z.ZodType<RestToolRow>;

export type McpToolRow = z.output<typeof toolRow>;
export type ToolAccess = "allow" | "deny" | "always";
const toolNameRow = z.object({ tool_name: z.string() });
const accessRow = toolNameRow.extend({
  access: z.enum(["allow", "deny"]).nullable().catch(null),
  decided_at: z.number(),
});
const searchRow = toolRow.extend({ connection_id: connectionId });
const countRow = z.object({ count: z.int() });
const staleRow = z.object({ connection_id: connectionId });
const columnRow = z.object({ name: z.string() });

const valueRow = z.object({ sealed: z.string() });
type CredentialKind = "bearer" | "oauth-app" | "rest-api";
const schemaRow = z.object({ sql: z.string() });
const oauthStateRow = z.object({
  status,
  last_error_code: z.string().nullable(),
  oauth_state: z.string().nullable(),
  oauth_expires: z.int().nullable(),
  oauth_used_state: z.string().nullable(),
  oauth_requested_by: memberId.nullable(),
});
type OAuthStateResult =
  | { kind: "accepted"; requestedBy: MemberId | null }
  | { kind: "repeat"; status: McpStatus; lastErrorCode: string | null }
  | {
      kind:
        | "unknown_connection"
        | "not_waiting"
        | "no_pending_state"
        | "state_mismatch"
        | "state_expired";
    };

/** A private connection's name is unique per owner; see `migrateNames`. */
const connectionsTable = `CREATE TABLE IF NOT EXISTS mcp_connections (
  id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL, org_id TEXT,
  name TEXT NOT NULL COLLATE NOCASE, preset TEXT, url TEXT NOT NULL, auth TEXT NOT NULL,
  visibility TEXT NOT NULL, owner_member_id TEXT NOT NULL, status TEXT NOT NULL,
  sdk_server_id TEXT NOT NULL UNIQUE, origin_channel TEXT NOT NULL, origin_thread_ts TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_error_code TEXT,
  link_nonce TEXT, oauth_state TEXT, oauth_expires INTEGER, oauth_used_state TEXT,
  oauth_requested_by TEXT, api TEXT, read_only INTEGER
)`;
/** Tables whose rows reference a connection. */
const dependents = ["mcp_credentials", "mcp_tools", "mcp_tool_policy", "mcp_tool_resets"] as const;
const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
const encoder = new TextEncoder();

async function contentHash(tool: McpToolRow) {
  const { name, description, input_schema, annotations } = tool;
  const data = encoder.encode(JSON.stringify([name, description, input_schema, annotations]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `?, ?, …` for an `IN` list. */
function placeholders(values: readonly unknown[]) {
  return values.map(() => "?").join(", ");
}

export function newConnectionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return "c_" + Array.from(bytes, (byte) => alphabet[byte & 31]).join("");
}

export class McpStore {
  private readonly sql: SqlStorage;
  constructor(private readonly storage: DurableObjectStorage) {
    const { sql } = storage;
    this.sql = sql;
    sql.exec(connectionsTable);
    // The name migration copies all columns in order, so add this column before rebuilding.
    const connectionColumns = columnRow
      .array()
      .parse(sql.exec("PRAGMA table_info(mcp_connections)").toArray());
    // In the table's column order: the name migration copies rows by position.
    for (const [added, type] of [
      ["oauth_used_state", "TEXT"],
      ["oauth_requested_by", "TEXT"],
      ["api", "TEXT"],
      ["read_only", "INTEGER"],
    ] as const)
      if (!connectionColumns.some(({ name }) => name === added))
        sql.exec(`ALTER TABLE mcp_connections ADD COLUMN ${added} ${type}`);
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_credentials (
      connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, sealed TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (connection_id, kind)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_tools (
      connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
      name TEXT NOT NULL, description TEXT NOT NULL, input_schema TEXT NOT NULL, annotations TEXT NOT NULL,
      allowed INTEGER NOT NULL, discovered_at INTEGER NOT NULL, PRIMARY KEY (connection_id, name)
    )`);
    // Durable Objects created before the tool index have the table without this column.
    const columns = columnRow.array().parse(sql.exec("PRAGMA table_info(mcp_tools)").toArray());
    if (!columns.some(({ name }) => name === "content_hash"))
      sql.exec("ALTER TABLE mcp_tools ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''");
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_tool_policy (
      connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL, decided_by TEXT NOT NULL, decided_at INTEGER NOT NULL,
      PRIMARY KEY (connection_id, tool_name)
    )`);
    // Rows written before per-tool deny existed record an admin's allow.
    const policyColumns = columnRow
      .array()
      .parse(sql.exec("PRAGMA table_info(mcp_tool_policy)").toArray());
    if (!policyColumns.some(({ name }) => name === "access"))
      sql.exec("ALTER TABLE mcp_tool_policy ADD COLUMN access TEXT NOT NULL DEFAULT 'allow'");
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_tool_resets (
      connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL, PRIMARY KEY (connection_id, tool_name)
    )`);
    this.migrateNames();
    // FTS5 is supported in Durable Object SQLite. `search` weights name words highest.
    sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS mcp_tool_search USING fts5(
      connection_id UNINDEXED, name UNINDEXED, words_name, words_description, words_params,
      tokenize = 'porter unicode61'
    )`);
    const count = (table: string) =>
      countRow.parse(sql.exec(`SELECT COUNT(*) AS count FROM ${table}`).one()).count;
    if (!count("mcp_tool_search") && count("mcp_tools")) {
      storage.transactionSync(() => {
        const rows = searchRow
          .array()
          .parse(
            sql
              .exec(
                "SELECT connection_id, name, description, input_schema, annotations FROM mcp_tools",
              )
              .toArray(),
          );
        for (const row of rows) this.index(row.connection_id, row);
      });
    }
  }

  /**
   * Names were unique per workspace, so only one member could connect a personal preset such as
   * Gmail. A private name is now unique per owner. SQLite can't drop a column's UNIQUE, so a
   * Durable Object with the old table gets it rebuilt, with every row and its dependents kept.
   */
  private migrateNames() {
    const { sql } = this;
    const table = schemaRow.parse(
      sql
        .exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mcp_connections'")
        .one(),
    );
    if (/name TEXT NOT NULL UNIQUE/i.test(table.sql)) {
      // Dropping the old table deletes its dependents' rows (ON DELETE CASCADE): copy them first.
      const tables = ["mcp_connections", ...dependents];
      this.storage.transactionSync(() => {
        for (const name of tables)
          sql.exec(`CREATE TABLE carl_migrate_${name} AS SELECT * FROM ${name}`);
        sql.exec("DROP TABLE mcp_connections");
        sql.exec(connectionsTable);
        for (const name of tables) {
          sql.exec(`DELETE FROM ${name}`);
          sql.exec(`INSERT INTO ${name} SELECT * FROM carl_migrate_${name}`);
          sql.exec(`DROP TABLE carl_migrate_${name}`);
        }
      });
    }
    const index = schemaRow
      .array()
      .parse(
        sql
          .exec(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'mcp_connections_name'",
          )
          .toArray(),
      )[0];
    if (index && /\bpreset\s+IS\s+NULL\b/i.test(index.sql)) return;
    // Keep the name so older versions skip rebuilding the index after a rollback.
    this.storage.transactionSync(() => {
      if (index) sql.exec("DROP INDEX mcp_connections_name");
      sql.exec(`CREATE UNIQUE INDEX mcp_connections_name ON mcp_connections
        (name COLLATE NOCASE, (preset IS NULL),
         (CASE visibility WHEN 'private' THEN owner_member_id ELSE '' END))`);
    });
  }

  private index(id: string, tool: Pick<McpToolRow, "name" | "description" | "input_schema">) {
    const words = toolSearchText(tool);
    this.sql.exec(
      `INSERT INTO mcp_tool_search
      (connection_id, name, words_name, words_description, words_params) VALUES (?, ?, ?, ?, ?)`,
      id,
      tool.name,
      words.name,
      words.description,
      words.params,
    );
  }

  create(row: NewConnection, sealedApp?: string) {
    this.storage.transactionSync(() => {
      this.insert(row);
      if (sealedApp) this.saveCredential(row.id, "oauth-app", sealedApp);
    });
  }

  private insert(row: NewConnection) {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO mcp_connections
      (id, workspace_id, org_id, name, preset, url, auth, visibility, owner_member_id,
        status, sdk_server_id, origin_channel, origin_thread_ts, created_at, updated_at, api)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.workspace_id,
      row.org_id,
      row.name,
      row.preset,
      row.url,
      row.auth,
      row.visibility,
      row.owner_member_id,
      row.status,
      row.sdk_server_id,
      row.origin_channel,
      row.origin_thread_ts,
      now,
      now,
      row.api ? JSON.stringify(row.api) : null,
    );
  }

  list() {
    return connectionRow
      .array()
      .parse(this.sql.exec("SELECT * FROM mcp_connections ORDER BY name").toArray());
  }

  get(id: string) {
    const row = this.sql.exec("SELECT * FROM mcp_connections WHERE id = ?", id).toArray()[0];
    return row && connectionRow.parse(row);
  }

  state(row: McpConnection, next: McpStatus, code: string | null = null) {
    this.sql.exec(
      `UPDATE mcp_connections SET status = ?, last_error_code = ?, updated_at = ?
      WHERE id = ?`,
      next,
      code,
      Date.now(),
      row.id,
    );
  }

  setReadOnly(row: McpConnection, readOnly: boolean) {
    this.sql.exec(
      "UPDATE mcp_connections SET read_only = ?, updated_at = ? WHERE id = ?",
      Number(readOnly),
      Date.now(),
      row.id,
    );
  }

  setAuth(row: McpConnection, auth: McpConnection["auth"]) {
    this.sql.exec("UPDATE mcp_connections SET auth = ? WHERE id = ?", auth, row.id);
  }

  updateOrigin(row: McpConnection, channel: string, thread: string) {
    this.sql.exec(
      "UPDATE mcp_connections SET origin_channel = ?, origin_thread_ts = ? WHERE id = ?",
      channel,
      thread,
      row.id,
    );
  }

  delete(id: string) {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM mcp_credentials WHERE connection_id = ?", id);
      this.sql.exec("DELETE FROM mcp_tools WHERE connection_id = ?", id);
      this.sql.exec("DELETE FROM mcp_tool_search WHERE connection_id = ?", id);
      this.sql.exec("DELETE FROM mcp_tool_policy WHERE connection_id = ?", id);
      this.sql.exec("DELETE FROM mcp_connections WHERE id = ?", id);
    });
  }

  issueLink(id: string, nonce: string | null) {
    this.sql.exec(
      `UPDATE mcp_connections SET link_nonce = ?, oauth_state = NULL, oauth_expires = NULL,
        oauth_used_state = NULL WHERE id = ?`,
      nonce,
      id,
    );
  }

  replaceOwnApp(row: McpConnection, sealed: string) {
    this.storage.transactionSync(() => {
      this.saveCredential(row.id, "oauth-app", sealed);
      this.sql.exec(
        `UPDATE mcp_connections SET auth = 'oauth', owner_member_id = ?,
          origin_channel = ?, origin_thread_ts = ? WHERE id = ?`,
        row.owner_member_id,
        row.origin_channel,
        row.origin_thread_ts,
        row.id,
      );
      this.state(row, "pending");
      this.issueLink(row.id, null);
    });
  }

  /** Saves a REST API's settings with the credential they describe. */
  saveApi(row: McpConnection, api: RestApi, sealed: string) {
    this.storage.transactionSync(() => {
      this.saveCredential(row.id, "rest-api", sealed);
      this.sql.exec("UPDATE mcp_connections SET api = ? WHERE id = ?", JSON.stringify(api), row.id);
    });
  }

  checkLink(id: string, nonce: string, consume: boolean) {
    const statement = consume
      ? "UPDATE mcp_connections SET link_nonce = NULL WHERE id = ? AND link_nonce = ? RETURNING id"
      : "SELECT id FROM mcp_connections WHERE id = ? AND link_nonce = ?";
    return this.sql.exec(statement, id, nonce).toArray().length === 1;
  }

  setOAuthState(id: string, state: string, expires: number, requestedBy?: MemberId) {
    this.sql.exec(
      `UPDATE mcp_connections SET oauth_state = ?, oauth_expires = ?, oauth_used_state = NULL,
        oauth_requested_by = ? WHERE id = ?`,
      state,
      expires,
      requestedBy ?? null,
      id,
    );
  }

  takeOAuthState(id: string, state: string): OAuthStateResult {
    return this.storage.transactionSync(() => {
      const raw = this.sql
        .exec(
          `SELECT status, last_error_code, oauth_state, oauth_expires, oauth_used_state,
            oauth_requested_by
          FROM mcp_connections WHERE id = ?`,
          id,
        )
        .toArray()[0];
      if (!raw) return { kind: "unknown_connection" };
      const row = oauthStateRow.parse(raw);
      if (row.oauth_used_state === state)
        return { kind: "repeat", status: row.status, lastErrorCode: row.last_error_code };
      if (!["pending", "failed", "needs_auth"].includes(row.status)) return { kind: "not_waiting" };
      if (row.oauth_state === null) return { kind: "no_pending_state" };
      if (row.oauth_state !== state) return { kind: "state_mismatch" };
      if (row.oauth_expires === null || row.oauth_expires <= Date.now())
        return { kind: "state_expired" };
      this.sql.exec(
        `UPDATE mcp_connections SET oauth_used_state = oauth_state, oauth_state = NULL,
          oauth_expires = NULL WHERE id = ?`,
        id,
      );
      return { kind: "accepted", requestedBy: row.oauth_requested_by };
    });
  }

  saveCredential(id: string, kind: CredentialKind, sealed: string) {
    this.sql.exec(
      `INSERT INTO mcp_credentials (connection_id, kind, sealed, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT (connection_id, kind) DO UPDATE SET
      sealed = excluded.sealed, updated_at = excluded.updated_at`,
      id,
      kind,
      sealed,
      Date.now(),
    );
  }

  credential(id: string, kind: CredentialKind) {
    const row = this.sql
      .exec("SELECT sealed FROM mcp_credentials WHERE connection_id = ? AND kind = ?", id, kind)
      .toArray()[0];
    return row && valueRow.parse(row).sealed;
  }

  async replaceTools(id: string, tools: ReadonlyMap<string, McpToolRow>) {
    const hashed = await Promise.all(
      [...tools.values()].map(async (tool) => ({ tool, hash: await contentHash(tool) })),
    );
    this.storage.transactionSync(() => {
      const now = Date.now();
      this.sql.exec("DELETE FROM mcp_tools WHERE connection_id = ?", id);
      this.sql.exec("DELETE FROM mcp_tool_search WHERE connection_id = ?", id);
      for (const { tool, hash } of hashed) {
        // `allowed` is a legacy column; the tool policy is decided on read.
        this.sql.exec(
          `INSERT INTO mcp_tools (connection_id, name, description, input_schema, annotations,
            allowed, discovered_at, content_hash) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
          id,
          tool.name,
          tool.description,
          tool.input_schema,
          tool.annotations,
          now,
          hash,
        );
        this.index(id, tool);
      }
    });
  }

  /**
   * Tools of these connections that match any word of the query, best first by BM25 with name
   * words weighted highest. Each word is quoted, so no FTS syntax from the query reaches SQLite.
   */
  search(connectionIds: readonly string[], query: string, limit: number) {
    const words = searchWords(query, 16);
    if (!words.length || !connectionIds.length) return [];
    const match = words.map((word) => `"${word}"`).join(" OR ");
    return searchRow.array().parse(
      this.sql
        .exec(
          `SELECT t.connection_id, t.name, t.description, t.input_schema, t.annotations
          FROM mcp_tool_search AS s
          JOIN mcp_tools AS t ON t.connection_id = s.connection_id AND t.name = s.name
          WHERE mcp_tool_search MATCH ? AND s.connection_id IN (${placeholders(connectionIds)})
          ORDER BY bm25(mcp_tool_search, 0, 0, 5.0, 1.0, 2.0) LIMIT ?`,
          match,
          ...connectionIds,
          limit,
        )
        .toArray(),
    );
  }

  /** Connections among these whose oldest cached tool was discovered before `cutoff`. */
  discoveredBefore(connectionIds: readonly string[], cutoff: number) {
    if (!connectionIds.length) return [];
    return staleRow
      .array()
      .parse(
        this.sql
          .exec(
            `SELECT connection_id FROM mcp_tools
            WHERE connection_id IN (${placeholders(connectionIds)})
            GROUP BY connection_id HAVING MIN(discovered_at) < ?`,
            ...connectionIds,
            cutoff,
          )
          .toArray(),
      )
      .map(({ connection_id }) => connection_id);
  }

  tools(id: string) {
    return toolRow
      .array()
      .parse(
        this.sql
          .exec(
            "SELECT name, description, input_schema, annotations FROM mcp_tools WHERE connection_id = ? ORDER BY name",
            id,
          )
          .toArray(),
      );
  }

  /** Admin overrides from `connection <id> allow|deny <tool>`, by tool name. */
  toolAccess(id: string): Map<string, ToolAccess> {
    const rows = accessRow
      .array()
      .parse(
        this.sql
          .exec(
            "SELECT tool_name, access, decided_at FROM mcp_tool_policy WHERE connection_id = ?",
            id,
          )
          .toArray(),
      );
    return new Map(
      rows.map(({ tool_name, access, decided_at }) => [
        tool_name,
        access === "deny" && decided_at < 0 ? "always" : (access ?? "deny"),
      ]),
    );
  }

  /** Drops and remembers Auto and Always allow overrides, and returns this attempt's resets. */
  clearGrants(id: string) {
    return this.storage.transactionSync(() => {
      const reset = toolNameRow.array().parse(
        this.sql
          .exec(
            `DELETE FROM mcp_tool_policy WHERE connection_id = ?
          AND (access = 'allow' OR (access = 'deny' AND decided_at < 0)) RETURNING tool_name`,
            id,
          )
          .toArray(),
      );
      for (const { tool_name } of reset)
        this.sql.exec(
          "INSERT INTO mcp_tool_resets (connection_id, tool_name) VALUES (?, ?) ON CONFLICT DO NOTHING",
          id,
          tool_name,
        );
      return reset.map(({ tool_name }) => tool_name);
    });
  }

  pendingToolResets(id: string) {
    return toolNameRow
      .array()
      .parse(
        this.sql
          .exec("SELECT tool_name FROM mcp_tool_resets WHERE connection_id = ?", id)
          .toArray(),
      )
      .map(({ tool_name }) => tool_name);
  }

  clearToolResets(id: string) {
    this.sql.exec("DELETE FROM mcp_tool_resets WHERE connection_id = ?", id);
  }

  private forgetToolReset(id: string, tool: string) {
    this.sql.exec(
      "DELETE FROM mcp_tool_resets WHERE connection_id = ? AND tool_name = ?",
      id,
      tool,
    );
  }

  clearToolAccess(id: string, tool: string) {
    this.storage.transactionSync(() => {
      this.sql.exec(
        "DELETE FROM mcp_tool_policy WHERE connection_id = ? AND tool_name = ?",
        id,
        tool,
      );
      this.forgetToolReset(id, tool);
    });
  }

  setToolAccess(id: string, tool: string, member: string, access: ToolAccess) {
    this.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO mcp_tool_policy (connection_id, tool_name, decided_by, decided_at, access)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (connection_id, tool_name) DO UPDATE SET
        decided_by = excluded.decided_by, decided_at = excluded.decided_at, access = excluded.access`,
        id,
        tool,
        member,
        // Older code reads the grant as Off. Its next allow or deny replaces the marker.
        access === "always" ? -Date.now() : Date.now(),
        access === "always" ? "deny" : access,
      );
      this.forgetToolReset(id, tool);
    });
  }
}
