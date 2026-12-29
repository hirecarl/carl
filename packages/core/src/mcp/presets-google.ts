import type { McpPresetDefinition } from "./preset-definition.js";

/** Google Workspace and Google Cloud presets. All sign in with the operator's Google client. Checked on 2026-12-29 (ADR 0030). */
export const googlePresets = {
  "google-docs": {
    name: "Google Docs",
    // Google's endpoint for MCP clients without form elicitation (see Gmail). `update_doc` asks.
    url: "https://docsmcp.googleapis.com/mcp/v1self",
    auth: "oauth",
    oauthClient: {
      vendor: "google",
      // From the setup guide in `docs`.
      scopes: [
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/drive.file",
        "https://www.googleapis.com/auth/documents.readonly",
        "https://www.googleapis.com/auth/documents",
      ],
      params: { access_type: "offline", prompt: "consent" },
    },
    private: true,
    aliases: ["google docs", "gdocs"],
    docs: "https://developers.google.com/workspace/docs/api/guides/configure-mcp-server",
    capabilities: "read your documents and edit them",
    readOnly: new Set(["read_doc"]),
  },
  "google-sheets": {
    name: "Google Sheets",
    // Google's endpoint for MCP clients without form elicitation (see Gmail). The guide lists
    // these two
    // as reads; its appends, updates and copies ask.
    url: "https://sheetsmcp.googleapis.com/mcp/v1self",
    auth: "oauth",
    oauthClient: {
      vendor: "google",
      // From the setup guide in `docs`.
      scopes: [
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/drive.file",
        "https://www.googleapis.com/auth/spreadsheets.readonly",
        "https://www.googleapis.com/auth/spreadsheets",
      ],
      params: { access_type: "offline", prompt: "consent" },
    },
    private: true,
    aliases: ["google sheets", "gsheets"],
    docs: "https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server",
    capabilities: "read your spreadsheets and their values, and edit them",
    readOnly: new Set(["get_spreadsheet", "get_values"]),
  },
  "google-slides": {
    name: "Google Slides",
    // Google's endpoint for MCP clients without form elicitation (see Gmail).
    // `update_presentation` asks.
    url: "https://slidesmcp.googleapis.com/mcp/v1self",
    auth: "oauth",
    oauthClient: {
      vendor: "google",
      // From the setup guide in `docs`.
      scopes: [
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/drive.file",
        "https://www.googleapis.com/auth/presentations.readonly",
        "https://www.googleapis.com/auth/presentations",
      ],
      params: { access_type: "offline", prompt: "consent" },
    },
    private: true,
    aliases: ["google slides", "gslides"],
    docs: "https://developers.google.com/workspace/slides/api/guides/configure-mcp-server",
    capabilities: "read your presentations and slides, and edit them",
    readOnly: new Set(["read_presentation", "read_slide_page", "read_slide_page_thumbnail"]),
  },
  bigquery: {
    name: "BigQuery",
    // The guide says `execute_sql` is the only tool that writes, so it asks. Members also need
    // the
    // IAM roles the guide lists.
    url: "https://bigquery.googleapis.com/mcp",
    auth: "oauth",
    oauthClient: {
      vendor: "google",
      // From the setup guide in `docs`.
      scopes: ["https://www.googleapis.com/auth/bigquery"],
      params: { access_type: "offline", prompt: "consent" },
    },
    private: true,
    aliases: ["big query"],
    docs: "https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp",
    capabilities: "look up datasets and tables, and run read-only queries",
    readOnly: new Set([
      "list_dataset_ids",
      "list_table_ids",
      "get_dataset_info",
      "get_table_info",
      "execute_sql_readonly",
    ]),
  },
} satisfies Record<string, McpPresetDefinition>;
