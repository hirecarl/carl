import { z } from "zod";

export const mcpPreset = z.enum([
  "linear",
  "tavily",
  "github",
  "notion",
  "stripe",
  "atlassian",
  "sentry",
  "posthog",
  "granola",
  "intercom",
  "hubspot",
  "asana",
  "gmail",
  "google-calendar",
  "google-drive",
  "clickup",
  "monday-com",
  "airtable",
  "attio",
  "vercel",
  "amplitude",
  "mixpanel",
  "supabase",
  "neon",
  "miro",
  "todoist",
  "close-crm",
  "pipedrive",
  "fireflies",
  "calendly",
  "cloudflare",
  "gitlab",
  "incident-io",
  "plain-support",
  "apollo-io",
  "klaviyo",
  "coda-docs",
  "hex-tech",
  "make-com",
  "framer",
]);
export type McpPreset = z.output<typeof mcpPreset>;

/**
 * Vendors whose sign-in needs an OAuth client registered with the vendor in advance, because
 * they offer no dynamic client registration. Each vendor's client ID and secret come from this
 * pair of Worker variables: hosted Carl registers one app per vendor, self-hosters their own.
 */
export const mcpOAuthVendor = z.enum(["hubspot", "asana", "google"]);
export type McpOAuthVendor = z.output<typeof mcpOAuthVendor>;

export const mcpOAuthClientVars: Readonly<
  Record<
    McpOAuthVendor,
    { vendor: string; clientId: string; clientSecret: string; workspaces: string }
  >
> = {
  hubspot: {
    vendor: "HubSpot",
    clientId: "MCP_HUBSPOT_CLIENT_ID",
    clientSecret: "MCP_HUBSPOT_CLIENT_SECRET",
    workspaces: "MCP_HUBSPOT_WORKSPACES",
  },
  asana: {
    vendor: "Asana",
    clientId: "MCP_ASANA_CLIENT_ID",
    clientSecret: "MCP_ASANA_CLIENT_SECRET",
    workspaces: "MCP_ASANA_WORKSPACES",
  },
  google: {
    vendor: "Google",
    clientId: "MCP_GOOGLE_CLIENT_ID",
    clientSecret: "MCP_GOOGLE_CLIENT_SECRET",
    workspaces: "MCP_GOOGLE_WORKSPACES",
  },
};

/** A pre-registered OAuth client, from the vendor's pair of variables. */
export interface McpOAuthClient {
  readonly clientId: string;
  readonly clientSecret: string;
  /**
   * The only Slack workspaces that may use this client, from MCP_<VENDOR>_WORKSPACES. Absent,
   * every workspace may. Keeps a vendor's presets to test workspaces while the vendor reviews
   * the app, as Google does before unverified scopes reach real users.
   */
  readonly workspaces?: readonly string[];
}
/** The pre-registered clients this deployment has, by vendor. */
export type McpOAuthClients = Readonly<Partial<Record<McpOAuthVendor, McpOAuthClient>>>;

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

export const mcpPresets: Record<McpPreset, McpPresetDefinition> = {
  linear: {
    name: "Linear",
    url: "https://mcp.linear.app/mcp",
    auth: "oauth",
    docs: "https://linear.app/docs/mcp",
    alwaysAllowWrites: new Map([
      // Legacy create argument confirmed by agent/mcp-task.test.ts.
      ["create_issue", ["title"]],
      // https://linear.app/integrations/slack and https://github.com/linear/linear/issues/1049
      [
        "save_issue",
        [
          "id",
          "title",
          "description",
          "assignee",
          "labels",
          "priority",
          "state",
          "team",
          "project",
        ],
      ],
    ]),
    capabilities: "look up issues, projects, cycles, documents and comments",
    readOnly: new Set([
      // Verified against the live Linear server's tool list on 2026-12-05.
      "whoami",
      "get_workspace",
      "list_issues",
      "get_issue",
      "list_comments",
      "list_projects",
      "get_project",
      "list_teams",
      "get_team",
      "list_users",
      "get_user",
      "list_cycles",
      "list_documents",
      "get_document",
      "list_issue_statuses",
      "get_issue_status",
      "list_issue_labels",
      "list_project_labels",
      "search_documentation",
      "list_milestones",
      "get_milestone",
      "get_status_updates",
    ]),
  },
  tavily: {
    name: "Tavily",
    url: "https://mcp.tavily.com/mcp/",
    auth: "bearer",
    docs: "https://docs.tavily.com/documentation/mcp",
    key: { label: "Tavily API key", help: "Copy an API key from app.tavily.com." },
    capabilities: "search the web and read pages, citing its sources",
    readOnly: new Set(
      ["search", "extract", "crawl", "map"].flatMap((tool) => [`tavily_${tool}`, `tavily-${tool}`]),
    ),
  },
  github: {
    name: "GitHub",
    // The read-only endpoint offers only read tools, whatever the token allows. GitHub's OAuth
    // needs an app registered for each MCP host (no dynamic registration), so the preset takes a
    // personal access token as a bearer key. Source: docs (below) and docs/host-integration.md.
    url: "https://api.githubcopilot.com/mcp/readonly",
    auth: "bearer",
    docs: "https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md",
    key: {
      label: "GitHub personal access token",
      help: "Create a token with read access to the repositories Carl may read, at github.com/settings/tokens.",
    },
    capabilities: "look up repositories, files, commits, issues and pull requests",
    // Read tools of the default toolsets (context, repos, issues, pull_requests, users), from
    // https://github.com/github/github-mcp-server#tools on 2026-12-08.
    readOnly: new Set([
      "get_me",
      "get_teams",
      "get_team_members",
      "search_repositories",
      "get_file_contents",
      "search_code",
      "list_branches",
      "list_commits",
      "get_commit",
      "search_commits",
      "list_tags",
      "get_tag",
      "list_releases",
      "get_latest_release",
      "get_release_by_tag",
      "list_issues",
      "search_issues",
      "issue_read",
      "list_issue_types",
      "list_pull_requests",
      "search_pull_requests",
      "pull_request_read",
      "search_users",
    ]),
  },
  notion: {
    name: "Notion",
    // OAuth with dynamic registration or a client metadata document:
    // https://developers.notion.com/guides/mcp/build-mcp-client
    url: "https://mcp.notion.com/mcp",
    auth: "oauth",
    docs: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    capabilities: "search and read pages, databases and workspace members",
    // Notion's "search and read" tools that return content, from
    // https://developers.notion.com/guides/mcp/tools-search-reference on 2026-12-08.
    readOnly: new Set([
      "notion-search",
      "notion-fetch",
      "notion-get-self",
      "notion-get-users",
      "notion-get-teams",
    ]),
  },
  stripe: {
    name: "Stripe",
    // Stripe also offers OAuth, but its sessions end after 14 days. A restricted key tagged for
    // agent access suits a shared bot, can be limited to reads, and falls under Stripe's
    // approval rules: https://docs.stripe.com/keys#api-keys-for-autonomous-agents
    url: "https://mcp.stripe.com",
    auth: "bearer",
    docs: "https://docs.stripe.com/mcp",
    key: {
      label: "Stripe agent API key",
      help: "Create a restricted key for agent access with read permissions only, at dashboard.stripe.com/apikeys.",
    },
    capabilities: "look up customers, payments, subscriptions and invoices, and search Stripe docs",
    // From https://docs.stripe.com/mcp#tools on 2026-12-08: searches, details, and
    // `stripe_api_read`, which calls only GET methods. `stripe_api_write` and Treasury tools ask.
    readOnly: new Set([
      "stripe_api_search",
      "stripe_api_details",
      "stripe_api_read",
      "get_stripe_account_info",
      "search_stripe_documentation",
    ]),
  },
  atlassian: {
    name: "Atlassian",
    // Rovo MCP server v2. OAuth 2.1 with dynamic registration; an organization admin must first
    // allow Carl's domain: https://developer.atlassian.com/cloud/rovo-mcp/
    url: "https://mcp.atlassian.com/v2/mcp",
    auth: "oauth",
    docs: "https://support.atlassian.com/security-and-access-policies/docs/control-atlassian-rovo-mcp-server-settings/",
    aliases: ["jira", "confluence"],
    // https://developer.atlassian.com/cloud/rovo-mcp/guides/supported-tools/ (presets.test.ts)
    // https://github.com/atlassian/atlassian-mcp-server/tree/main/skills
    alwaysAllowWrites: new Map([
      [
        "createJiraIssue",
        ["cloudId", "projectKey", "issueType", "summary", "description", "assignee"],
      ],
    ]),
    capabilities: "search and read Jira issues and Confluence pages",
    // Primary tools in Atlassian's read and search groups, from
    // https://developer.atlassian.com/cloud/rovo-mcp/guides/supported-tools/ on 2026-12-08.
    // `executeRead` runs only tools Atlassian classes as reads; `executeWrite` and
    // `executeDestructive` ask.
    readOnly: new Set([
      "atlassianUserInfo",
      "getAccessibleAtlassianResources",
      "searchJiraIssuesUsingJql",
      "getJiraIssue",
      "listJiraIssueComments",
      "searchConfluence",
      "getConfluenceContent",
      "discover",
      "executeRead",
    ]),
  },
  sentry: {
    name: "Sentry",
    // OAuth with dynamic registration or a client metadata document. Carl checked the server's
    // OAuth metadata on 2026-12-09.
    url: "https://mcp.sentry.dev/mcp",
    auth: "oauth",
    docs: "https://docs.sentry.io/product/sentry-mcp/",
    capabilities: "look up issues, errors, stack traces, traces, releases and Sentry docs",
    // Tools annotated readOnlyHint in getsentry/sentry-mcp packages/mcp-core/src/tools/catalog
    // on 2026-12-09, limited to the ones issue triage needs. Writes and Seer analysis ask.
    readOnly: new Set([
      "whoami",
      "find_organizations",
      "find_teams",
      "find_projects",
      "find_releases",
      "get_release_details",
      "search_issues",
      "search_issue_events",
      "get_issue_details",
      "get_issue_activity",
      "get_issue_breadcrumbs",
      "get_issue_tag_values",
      "get_event_stacktrace",
      "find_related_issues",
      "search_events",
      "search_errors",
      "get_trace_details",
      "search_docs",
      "get_doc",
    ]),
  },
  posthog: {
    name: "PostHog",
    // OAuth with dynamic registration or a client metadata document, checked on 2026-12-09.
    // EU Cloud projects sign in through the same server.
    url: "https://mcp.posthog.com/mcp",
    auth: "oauth",
    docs: "https://posthog.com/docs/model-context-protocol",
    capabilities: "query product analytics, insights, dashboards, feature flags and experiments",
    // Tools annotated readOnlyHint in PostHog/posthog services/mcp/schema on 2026-12-09, limited
    // to product analytics. The server has over 1,300 tools; every other one asks.
    readOnly: new Set([
      "organizations-get",
      "projects-get",
      "read-data-schema",
      "event-definition-get",
      "execute-sql",
      "insights-list",
      "insight-get",
      "insight-query",
      "dashboards-get-all",
      "dashboard-get",
      "query-trends",
      "query-funnel",
      "query-retention",
      "query-web-overview",
      "query-web-stats",
      "feature-flag-get-all",
      "feature-flag-get-definition",
      "experiment-list",
      "experiment-get",
      "experiment-results-get",
      "query-error-tracking-issues-list",
      "query-error-tracking-issue",
      "surveys-get-all",
      "survey-stats",
      "docs-search",
    ]),
  },
  granola: {
    name: "Granola",
    // OAuth with dynamic registration or a client metadata document, checked on 2026-12-09.
    // Meeting notes are personal, so each member connects their own.
    url: "https://mcp.granola.ai/mcp",
    auth: "oauth",
    private: true,
    docs: "https://docs.granola.ai/help-center/sharing/integrations/mcp",
    capabilities: "search and read meeting notes, summaries and transcripts",
    // Granola's "Read-only" tools from the docs above on 2026-12-09. Transcript tools need a
    // paid Granola plan.
    readOnly: new Set([
      "search_meetings",
      "search_transcripts",
      "get_meetings",
      "get_meeting_transcript",
      "get_meeting_attachment",
      "list_meeting_folders",
      "list_templates",
      "get_account_info",
    ]),
  },
  intercom: {
    name: "Intercom",
    // US-hosted workspaces. OAuth with dynamic registration, checked on 2026-12-09. EU
    // workspaces connect https://mcp.eu.intercom.com/mcp by URL.
    url: "https://mcp.intercom.com/mcp",
    auth: "oauth",
    docs: "https://developers.intercom.com/docs/guides/mcp",
    capabilities: "search conversations, contacts, companies and Help Center articles",
    // The read tools from the docs above on 2026-12-09. Notes, conversation updates, article
    // edits and Fin Operator ask.
    readOnly: new Set([
      "search",
      "fetch",
      "search_conversations",
      "get_conversation",
      "search_contacts",
      "get_contact",
      "list_companies",
      "get_company",
      "list_articles",
      "search_articles",
      "get_article",
      "list_admins",
      "list_teams",
    ]),
  },
  hubspot: {
    name: "HubSpot",
    // No dynamic registration: the operator creates an MCP connector (Development > MCP
    // Connectors) with Carl's callback URL as its redirect URL. HubSpot derives the scopes from
    // the server's tools and the member's choices at install, so Carl asks for none. Endpoints
    // and PKCE checked against the server's OAuth metadata on 2026-12-10.
    url: "https://mcp.hubspot.com/",
    auth: "oauth",
    oauthClient: { vendor: "hubspot" },
    docs: "https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server",
    capabilities:
      "search and read CRM contacts, companies, deals, tickets, owners, lists and conversations",
    // The CRM and conversation reads from
    // https://developers.hubspot.com/docs/apps/developer-platform/build-apps/remote-mcp-server-tools
    // on 2026-12-10. Every `manage_*` tool writes and asks.
    readOnly: new Set([
      "get_user_details",
      "get_organization_details",
      "discover_hubspot_schema",
      "search_crm_objects",
      "get_crm_objects",
      "query_crm_data",
      "search_owners",
      "search_properties",
      "get_properties",
      "query_segments",
      "search_conversations",
      "get_conversation_channel_metadata",
      "search_communications",
    ]),
  },
  asana: {
    name: "Asana",
    // MCP server V2. No dynamic registration: the operator creates an "MCP app" in the Asana
    // developer console with Carl's callback URL and a distribution setting. The member picks one
    // workspace at sign-in. https://developers.asana.com/docs/integrating-with-asanas-mcp-server
    url: "https://mcp.asana.com/v2/mcp",
    auth: "oauth",
    oauthClient: { vendor: "asana" },
    docs: "https://developers.asana.com/docs/using-asanas-mcp-server",
    // https://developers.asana.com/docs/mcp-tools-reference (presets.test.ts)
    capabilities: "search and read tasks, projects, portfolios, status updates and teammates",
    // Read tools from https://developers.asana.com/docs/mcp-tools-reference on 2026-12-10.
    // Creates, updates, deletes and comments ask. `search_tasks` needs a paid Asana plan.
    readOnly: new Set([
      "search_objects",
      "get_me",
      "get_task",
      "get_task_stories",
      "get_tasks",
      "get_my_tasks",
      "search_tasks",
      "get_attachments",
      "get_project",
      "get_projects",
      "get_portfolio",
      "get_portfolios",
      "get_items_for_portfolio",
      "get_status_overview",
      "get_user",
      "get_users",
      "get_teams",
    ]),
  },
  gmail: {
    name: "Gmail",
    // Google's endpoint for MCP clients without form elicitation, which Carl doesn't support;
    // `/mcp/v1` keeps sending and sharing for clients that can show Google's approval form.
    // https://developers.google.com/workspace/guides/configure-mcp-servers
    url: "https://gmailmcp.googleapis.com/mcp/v1self",
    auth: "oauth",
    oauthClient: {
      vendor: "google",
      // The scopes Google's setup guide lists, without `gmail.settings.basic` (filters only).
      // All three are restricted: a public app needs verification and a security assessment.
      scopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.compose",
        "https://www.googleapis.com/auth/gmail.modify",
      ],
      params: { access_type: "offline", prompt: "consent" },
    },
    private: true,
    docs: "https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server",
    capabilities: "search and read your email threads, messages, drafts and labels",
    // Tools annotated readOnlyHint in the live server's tool list on 2026-12-10. Drafts, labels,
    // trash and spam ask.
    readOnly: new Set([
      "search_threads",
      "get_thread",
      "get_message",
      "list_drafts",
      "get_draft",
      "list_labels",
      "list_filters",
    ]),
  },
  "google-calendar": {
    name: "Google Calendar",
    // Google's endpoint for MCP clients without form elicitation (see Gmail).
    url: "https://calendarmcp.googleapis.com/mcp/v1self",
    auth: "oauth",
    oauthClient: {
      vendor: "google",
      // From Google's setup guide below.
      scopes: [
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events.freebusy",
        "https://www.googleapis.com/auth/calendar.events.readonly",
        "https://www.googleapis.com/auth/calendar.events",
      ],
      params: { access_type: "offline", prompt: "consent" },
    },
    private: true,
    aliases: ["gcal"],
    docs: "https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server",
    capabilities: "look up your calendars, events and free times",
    // Tools annotated readOnlyHint in the live server's tool list on 2026-12-10. Creating,
    // updating and answering events ask.
    readOnly: new Set([
      "list_calendars",
      "list_events",
      "get_event",
      "search_events",
      "suggest_time",
    ]),
  },
  "google-drive": {
    name: "Google Drive",
    // Google's endpoint for MCP clients without form elicitation (see Gmail).
    url: "https://drivemcp.googleapis.com/mcp/v1self",
    auth: "oauth",
    oauthClient: {
      vendor: "google",
      // From Google's setup guide below.
      scopes: [
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/drive.file",
      ],
      params: { access_type: "offline", prompt: "consent" },
    },
    private: true,
    aliases: ["gdrive"],
    docs: "https://developers.google.com/workspace/drive/api/guides/configure-mcp-server",
    capabilities: "search and read your files, folders and shared drives",
    // Tools annotated readOnlyHint in the live server's tool list on 2026-12-10, without
    // `download_file_content`, which Google's guide lists among actions. Creating, copying,
    // updating and trashing files ask.
    readOnly: new Set([
      "search_files",
      "list_recent_files",
      "get_file_metadata",
      "read_file_content",
      "get_file_permissions",
      "get_shared_drive_metadata",
      "list_file_revisions",
    ]),
  },
  clickup: {
    name: "ClickUp",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-11. ClickUp's MCP server takes no API keys.
    url: "https://mcp.clickup.com/mcp",
    auth: "oauth",
    docs: "https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server",
    // https://developer.clickup.com/docs/mcp-tools (presets.test.ts)
    // https://developer.clickup.com/docs/mcp-tools
    alwaysAllowWrites: new Map([
      ["clickup_update_task", ["workspace_id", "task_id", "name", "description", "status"]],
    ]),
    capabilities: "search and read tasks, comments, docs, chat messages, lists and time entries",
    // Tools of type Read with no side effects in https://developer.clickup.com/docs/mcp-tools
    // on 2026-12-11, without attachment downloads and the operator tools. Writes ask.
    readOnly: new Set([
      "clickup_search",
      "clickup_get_task",
      "clickup_filter_tasks",
      "clickup_get_custom_fields",
      "clickup_get_task_comments",
      "clickup_get_threaded_comments",
      "clickup_list_document_pages",
      "clickup_get_document_pages",
      "clickup_get_chat_channels",
      "clickup_get_chat_channel_messages",
      "clickup_get_chat_message_replies",
      "clickup_get_workspace_hierarchy",
      "clickup_get_list",
      "clickup_get_folder",
      "clickup_get_workspace_members",
      "clickup_find_member_by_name",
      "clickup_get_user",
      "clickup_get_time_entries",
      "clickup_get_current_time_entry",
      "clickup_get_task_time_in_status",
      "clickup_search_reminders",
    ]),
  },
  "monday-com": {
    name: "monday.com",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-11. Carl isn't one of monday.com's pre-approved clients,
    // so an account admin approves the connection at first sign-in:
    // https://developer.monday.com/api-reference/docs/mcp-dynamic-client-registration
    // The key isn't "monday", which would match the weekday in requests and schedules.
    url: "https://mcp.monday.com/mcp",
    auth: "oauth",
    // The alias matches "monday.com" in requests. Slack links it, so `connect` needs the key.
    aliases: ["monday.com"],
    docs: "https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp",
    capabilities: "search and read boards, items, updates, docs, workspaces and sprints",
    // Reads from https://developer.monday.com/api-reference/docs/platform-mcp-tools on
    // 2026-12-11, checked against readOnlyHint in mondaycom/mcp's agent toolkit. `all_monday_api`
    // also runs mutations and asks, like every create, update and manage tool.
    readOnly: new Set([
      "search",
      "get_user_context",
      "list_workspaces",
      "workspace_info",
      "get_board_info",
      "get_board_items_page",
      "board_insights",
      "get_board_activity",
      "get_column_type_info",
      "get_updates",
      "read_docs",
      "get_form",
      "list_users_and_teams",
      "get_monday_dev_sprints_boards",
      "get_sprints_metadata",
      "get_sprint_summary",
    ]),
  },
  airtable: {
    name: "Airtable",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-11. Organization admins can limit MCP access.
    url: "https://mcp.airtable.com/mcp",
    auth: "oauth",
    docs: "https://airtable.com/developers/agents/mcp/getting-started",
    capabilities: "search and read bases, tables, records, views and interfaces",
    // Reads from https://airtable.com/developers/agents/mcp/tools on 2026-12-11, limited to bases,
    // records and interfaces. Record, field, table, automation and interface changes ask.
    readOnly: new Set([
      "list_workspaces",
      "list_bases",
      "search_bases",
      "list_tables_for_base",
      "get_table_schema",
      "list_views_for_table",
      "list_records_for_table",
      "search_records",
      "list_pages_for_base",
      "list_records_for_page",
      "get_record_for_page",
      "get_form_schema",
    ]),
  },
  attio: {
    name: "Attio",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on
    // 2026-12-11. The `mcp` scope covers reads and writes alike.
    url: "https://mcp.attio.com/mcp",
    auth: "oauth",
    docs: "https://docs.attio.com/mcp/overview",
    capabilities: "search and read CRM records, lists, notes, tasks, emails, calls and reports",
    // Read, search and reporting tools from the docs above on 2026-12-11, including
    // `query-particle-sql`, which Attio documents as read-only SQL. Creates, updates, upserts,
    // merges and deletes ask.
    readOnly: new Set([
      "whoami",
      "search-records",
      "list-records",
      "get-records-by-ids",
      "list-objects",
      "list-attribute-definitions",
      "list-lists",
      "list-records-in-list",
      "list-list-attribute-definitions",
      "list-views",
      "get-view",
      "list-workspace-members",
      "list-workspace-teams",
      "list-tasks",
      "list-comments",
      "list-comment-replies",
      "list-activities",
      "list-activity-records",
      "list-activity-attribute-definitions",
      "search-notes-by-metadata",
      "semantic-search-notes",
      "get-note-body",
      "search-emails-by-metadata",
      "semantic-search-emails",
      "get-email-content",
      "search-meetings",
      "search-call-recordings-by-metadata",
      "semantic-search-call-recordings",
      "get-call-recording",
      "run-basic-report",
      "query-particle-sql",
    ]),
  },
  vercel: {
    name: "Vercel",
    // OAuth through a client metadata document, which Vercel accepts from clients it hasn't
    // reviewed, checked against the server's OAuth metadata on 2026-12-11.
    // https://vercel.com/docs/agent-resources/vercel-mcp#client-identification-with-cimd
    url: "https://mcp.vercel.com",
    auth: "oauth",
    docs: "https://vercel.com/docs/agent-resources/vercel-mcp",
    capabilities: "look up projects, deployments, build and runtime logs, domains and Vercel docs",
    // Reads from https://vercel.com/docs/agent-resources/vercel-mcp/tools on 2026-12-11, limited
    // to projects, deployments, logs and domains. Environment variables, Edge Config tokens and
    // deployment files can hold secrets, so they ask, like every deploy and update.
    readOnly: new Set([
      "get_auth_user",
      "list_teams",
      "get_team",
      "list_projects",
      "get_project",
      "list_deployments",
      "get_deployment",
      "list_deployment_events",
      "get_deployment_build_logs",
      "get_runtime_logs",
      "get_runtime_errors",
      "list_domains",
      "get_domain",
      "get_domain_config",
      "list_project_domains",
      "search_vercel_documentation",
    ]),
  },
  amplitude: {
    name: "Amplitude",
    // US data center. OAuth with dynamic registration or a client metadata document, checked
    // against the server's OAuth metadata on 2026-12-11. EU projects connect
    // https://mcp.eu.amplitude.com/mcp by URL.
    url: "https://mcp.amplitude.com/mcp",
    auth: "oauth",
    docs: "https://amplitude.com/docs/amplitude-ai/amplitude-mcp",
    capabilities: "query product analytics, saved charts, user activity and the event taxonomy",
    // Reads from https://amplitude.com/docs/amplitude-ai/amplitude-mcp/tools on 2026-12-11.
    // The `use_*` and `manage_*` tools mix reads and writes, so they ask.
    readOnly: new Set([
      "get_amplitude_context",
      "search_amp_entities",
      "get_from_url",
      "query_amplitude_data",
      "get_amplitude_charts",
      "get_amp_user_data",
      "search_amp_data_taxonomy",
      "get_amp_taxonomy",
      "get_group_types",
      "get_amp_session_replay_info",
    ]),
  },
  mixpanel: {
    name: "Mixpanel",
    // US data residency. OAuth with dynamic registration, checked against the server's OAuth
    // metadata on 2026-12-11. EU and India projects connect https://mcp-eu.mixpanel.com/mcp or
    // https://mcp-in.mixpanel.com/mcp by URL.
    url: "https://mcp.mixpanel.com/mcp",
    auth: "oauth",
    docs: "https://docs.mixpanel.com/docs/mcp",
    capabilities: "query events, funnels, retention, reports, dashboards, cohorts and experiments",
    // Query and retrieval tools from https://docs.mixpanel.com/docs/mcp#available-tools on
    // 2026-12-11. Creates, edits, merges and deletes ask.
    readOnly: new Set([
      "Get-Projects",
      "List-Organizations",
      "Get-Business-Context",
      "Run-Query",
      "Get-Query-Schema",
      "Get-Report",
      "List-Dashboards",
      "Get-Dashboard",
      "Get-Events",
      "List-Properties",
      "Get-Property-Values",
      "Search-Entities",
      "List-Cohorts",
      "Get-Cohort",
      "List-Metrics",
      "Get-Metric",
      "List-Experiments",
      "Get-Experiment",
      "List-Feature-Flags",
      "Get-Feature-Flag",
    ]),
  },
  supabase: {
    name: "Supabase",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on 2026-12-11.
    url: "https://mcp.supabase.com/mcp",
    auth: "oauth",
    docs: "https://supabase.com/docs/guides/ai-tools/mcp",
    capabilities: "look up projects, tables, migrations, logs, advisors, Edge Functions and docs",
    // Reads from https://supabase.com/docs/guides/ai-tools/mcp#available-tools on 2026-12-11,
    // checked against readOnlyHint in supabase-community/supabase-mcp. `execute_sql` can write and
    // asks, as do Edge Function source, publishable keys, notebooks and every create or deploy.
    readOnly: new Set([
      "list_projects",
      "get_project",
      "get_project_url",
      "list_organizations",
      "get_organization",
      "list_tables",
      "list_extensions",
      "list_migrations",
      "generate_typescript_types",
      "get_logs",
      "query_logs",
      "get_advisors",
      "list_edge_functions",
      "list_branches",
      "list_storage_buckets",
      "get_storage_config",
      "search_docs",
    ]),
  },
  neon: {
    name: "Neon",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-11.
    url: "https://mcp.neon.tech/mcp",
    auth: "oauth",
    docs: "https://neon.com/docs/ai/neon-mcp-server",
    capabilities:
      "look up projects, branches, databases, computes, operations, usage and Neon docs",
    // Tools marked readOnlySafe in https://mcp.neon.tech/api/list-tools on 2026-12-11, limited to
    // projects, branches and docs. SQL, logs, roles (which return passwords) and tools that wake a
    // suspended compute ask, like every create, update and delete.
    readOnly: new Set([
      "list_organizations",
      "search",
      "fetch",
      "search_docs",
      "get_doc",
      "list_incidents",
      "list_projects",
      "count_projects",
      "describe_project",
      "list_operations",
      "get_operation",
      "get_project_consumption",
      "get_branch_consumption",
      "list_branches",
      "get_branch",
      "get_default_branch",
      "compare_database_schema",
      "list_postgres_databases",
      "get_postgres_database",
      "list_postgres_endpoints",
      "list_branch_computes",
      "get_postgres_endpoint",
      "list_snapshots",
    ]),
  },
  miro: {
    name: "Miro",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on 2026-12-11.
    // On Enterprise plans a company admin turns on MCP first.
    url: "https://mcp.miro.com/",
    auth: "oauth",
    docs: "https://developers.miro.com/docs/connecting-to-miro-mcp",
    capabilities: "search and read boards, spaces, comments, tables and board content",
    // Reads from https://developers.miro.com/docs/miro-mcp-tools on 2026-12-11. Upload and
    // download URLs ask, like every create, share and update.
    readOnly: new Set([
      "user_who_am_i",
      "user_search_organization_users",
      "content_search",
      "board_search_boards",
      "board_get_space",
      "space_list",
      "space_list_boards",
      "space_list_children",
      "content_item_list_roles",
      "canvas_search",
      "canvas_read_as_svg",
      "image_get_data",
      "comment_list_comments",
      "blog_post_list",
      "table_get_latest_update_history",
      "get_brand_context",
    ]),
  },
  todoist: {
    name: "Todoist",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-11. Tasks are personal, so each member connects their own.
    url: "https://ai.todoist.net/mcp",
    auth: "oauth",
    private: true,
    docs: "https://www.todoist.com/help/todoist/todoist-and-ai/connect-todoist-to-an-ai-assistant-xMSzFfHng",
    capabilities: "find tasks, projects, sections, comments, reminders, labels and activity",
    // Find, fetch and stats tools from src/utils/tool-names.ts in todoist/todoist-mcp on
    // 2026-12-11. Attachments, exports and health analysis ask, like every add and update.
    readOnly: new Set([
      "user-info",
      "get-user-status",
      "list-workspaces",
      "search",
      "fetch",
      "fetch-object",
      "get-overview",
      "find-tasks",
      "find-tasks-by-date",
      "find-completed-tasks",
      "find-projects",
      "find-folders",
      "find-sections",
      "find-comments",
      "find-reminders",
      "find-labels",
      "find-filters",
      "find-templates",
      "find-activity",
      "find-project-collaborators",
      "get-productivity-stats",
      "get-project-health",
      "get-project-activity-stats",
      "get-workspace-insights",
    ]),
  },
  "close-crm": {
    name: "Close",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on 2026-12-11.
    // The key isn't "close", which would match the verb in requests.
    url: "https://mcp.close.com/mcp",
    auth: "oauth",
    // The aliases match "Close CRM" and "close.com" in requests. Slack links the domain, so
    // `connect` needs the key.
    aliases: ["close crm", "close.com"],
    docs: "https://developer.close.com/mcp",
    capabilities: "search and read leads, contacts, opportunities, activities, tasks and notes",
    // Tools of the mcp.read scope in https://developer.close.com/mcp/tools on 2026-12-11,
    // limited to CRM records, without billing, phone numbers and voice agents. Writes ask.
    readOnly: new Set([
      "org_info",
      "org_users",
      "find_groups",
      "find_leads",
      "find_contacts",
      "find_opportunities",
      "find_activities",
      "find_notes",
      "find_tasks",
      "find_call_tasks",
      "fetch_call_task",
      "fetch_objects",
      "list_objects",
      "aggregate_objects",
      "describe_fields",
      "fetch_email",
      "fetch_sms",
      "fetch_meeting",
      "fetch_meeting_transcript",
      "find_smart_views",
      "fetch_smart_view",
      "find_lead_statuses",
      "find_pipelines_and_opportunity_statuses",
      "find_lead_custom_fields",
      "find_contact_custom_fields",
      "find_opportunity_custom_fields",
      "find_custom_object_types",
      "fetch_custom_object_type",
      "find_custom_object_instances",
      "find_custom_activities",
      "find_custom_activity_instances",
      "find_email_templates",
      "find_sms_templates",
      "close_product_knowledge_search",
    ]),
  },
  pipedrive: {
    name: "Pipedrive",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-11.
    url: "https://mcp.pipedrive.ai/mcp",
    auth: "oauth",
    docs: "https://support.pipedrive.com/en/article/mcp",
    capabilities:
      "search and read deals, leads, people, organizations, activities, notes and projects",
    // Reads from https://support.pipedrive.com/en/article/mcp-tools on 2026-12-11. Mail tools read
    // the connecting member's synced inbox, so they ask, like every add, update and conversion.
    readOnly: new Set([
      "getAccountContext",
      "getDeals",
      "getDeal",
      "searchDeals",
      "getLeads",
      "getLead",
      "searchLeads",
      "getLeadConversionStatus",
      "getPersons",
      "getPerson",
      "searchPersons",
      "getOrganizations",
      "getOrganization",
      "searchOrganization",
      "getActivities",
      "getActivity",
      "getNotes",
      "getNote",
      "getProducts",
      "getProduct",
      "searchProduct",
      "getStages",
      "getStage",
      "getProjects",
      "getProject",
      "searchProjects",
    ]),
  },
  fireflies: {
    name: "Fireflies",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-11.
    // Meeting transcripts are personal, so each member connects their own.
    url: "https://api.fireflies.ai/mcp",
    auth: "oauth",
    private: true,
    docs: "https://docs.fireflies.ai/getting-started/mcp-configuration",
    capabilities: "search and read meeting transcripts, summaries, channels and soundbites",
    // Reads from https://docs.fireflies.ai/mcp-tools/overview on 2026-12-11. Sharing, uploads,
    // Fred sessions and meeting changes ask.
    readOnly: new Set([
      "fireflies_search",
      "fireflies_fetch",
      "fireflies_get_transcripts",
      "fireflies_get_transcript",
      "fireflies_get_summary",
      "fireflies_get_active_meetings",
      "fireflies_get_analytics",
      "fireflies_list_channels",
      "fireflies_get_channel",
      "fireflies_get_soundbites",
      "fireflies_get_user",
      "fireflies_get_usergroups",
      "fireflies_get_user_contacts",
    ]),
  },
  calendly: {
    name: "Calendly",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on 2026-12-11.
    // A scheduling account is personal, so each member connects their own.
    url: "https://mcp.calendly.com",
    auth: "oauth",
    private: true,
    docs: "https://developer.calendly.com/docs/mcp/calendly-mcp-server",
    capabilities: "look up event types, availability, scheduled meetings, contacts and recaps",
    // Reads from https://developer.calendly.com/docs/mcp/supported-tools on 2026-12-11. Invitee
    // records carry cancel and reschedule links, so they ask, like every booking and change.
    readOnly: new Set([
      "users-get_current_user",
      "users-get_user",
      "organizations-get_organization",
      "organizations-list_organization_memberships",
      "organizations-get_organization_membership",
      "event_types-list_event_types",
      "event_types-get_event_type",
      "event_types-list_event_type_available_times",
      "event_types-list_event_type_availability_schedule",
      "availability-list_user_availability_schedules",
      "availability-get_user_availability_schedule",
      "availability-list_user_busy_times",
      "locations-list_user_meeting_locations",
      "meetings-list_events",
      "meetings-get_event",
      "meetings-get_invitee_no_show",
      "routing_forms-list_routing_forms",
      "routing_forms-get_routing_form",
      "routing_forms-list_routing_form_submissions",
      "routing_forms-get_routing_form_submission",
      "contacts-list_contacts",
      "contacts-get_contact",
      "contacts-list_custom_fields",
      "contact_lists-get_contact_lists",
      "notes-get_notes",
      "notetaker-list_recaps",
      "notetaker-get_recap",
      "notetaker-get_recap_transcript",
    ]),
  },
  cloudflare: {
    name: "Cloudflare",
    // OAuth with dynamic registration or a client metadata document, checked on 2026-12-15:
    // https://mcp.cloudflare.com/.well-known/oauth-protected-resource/mcp
    // https://mcp.cloudflare.com/.well-known/oauth-authorization-server
    url: "https://mcp.cloudflare.com/mcp?codemode=false",
    auth: "oauth",
    docs: "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
    capabilities: "look up accounts, DNS records, Worker names and Cloudflare docs",
    // Native tool names checked on 2026-12-15 in the docs above and Cloudflare's generated tools:
    // https://github.com/cloudflare/mcp/tree/main/src/generated/forge-mcp
    // Zone details can include verification keys. They ask, as do raw logs, Worker source,
    // tools that return credentials, and every write.
    readOnly: new Set([
      "docs",
      "accounts_list",
      "accounts_get",
      "dns_records_list",
      "dns_records_get",
      "workers_scripts_search",
    ]),
  },
  gitlab: {
    name: "GitLab",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on 2026-12-17.
    url: "https://gitlab.com/api/v4/mcp",
    auth: "oauth",
    docs: "https://docs.gitlab.com/user/model_context_protocol/mcp_server/",
    capabilities: "look up projects, groups, work items, merge requests and releases",
    // Reads from https://docs.gitlab.com/user/model_context_protocol/mcp_server_tools/ on
    // 2026-12-17. Personal to-dos, repository files, CI job details and artifacts ask.
    readOnly: new Set([
      "get_project",
      "list_projects",
      "get_group",
      "list_groups",
      "list_milestones",
      "search_labels",
      "get_work_item",
      "list_work_items",
      "get_work_item_types",
      "get_merge_request",
      "list_merge_requests",
      "list_branches",
      "list_releases",
      "list_tags",
    ]),
  },
  "incident-io": {
    name: "incident.io",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-17.
    url: "https://mcp.incident.io/mcp",
    auth: "oauth",
    aliases: ["incident.io"],
    docs: "https://docs.incident.io/ai/remote-mcp",
    capabilities: "look up incident statistics, post-incident tasks and on-call schedules",
    // Reads from https://docs.incident.io/ai/remote-mcp on 2026-12-17. Raw alert payloads,
    // activity logs, telemetry queries and API passthrough ask.
    readOnly: new Set(["incident_stats", "post_incident_task_list", "schedule_show"]),
  },
  "plain-support": {
    name: "Plain",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-17.
    url: "https://mcp.plain.com/mcp",
    auth: "oauth",
    aliases: ["plain support", "plain.com"],
    docs: "https://plain.com/docs/integrations/mcp-server",
    capabilities: "look up workspace labels, thread fields, tiers and business hours",
    // Reads from https://plain.com/docs/getting-started and
    // https://plain.com/docs/product/integrations/zendesk-migration on 2026-12-17.
    // Customer conversations, saved replies and interactive views ask.
    readOnly: new Set([
      "getMyWorkspace",
      "getLabels",
      "getThreadFieldSchemas",
      "businessHoursSchedules",
      "serviceLevelAgreementPolicies",
      "tiers",
    ]),
  },
  "apollo-io": {
    name: "Apollo",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-17. Members can send from their linked mailboxes.
    url: "https://mcp.apollo.io/mcp",
    auth: "oauth",
    // Apollo's token endpoint answered a client metadata document's ID with invalid_client
    // on 2026-12-19, after its consent screen accepted it.
    registerClient: true,
    private: true,
    aliases: ["apollo.io", "apollo sales"],
    docs: "https://docs.apollo.io/docs/apollo-mcp",
    capabilities: "find prospects, companies and outreach sequences",
    // Reads from the Apollo MCP plugin README and its prospect skill on 2026-12-17:
    // https://github.com/apolloio/apollo-mcp-plugin
    // Paid company search, enrichment, connected mail accounts and sending ask.
    readOnly: new Set([
      "apollo_mixed_people_api_search",
      "apollo_organizations_lookup",
      "apollo_emailer_campaigns_search",
    ]),
  },
  klaviyo: {
    name: "Klaviyo",
    // OAuth with dynamic registration or a client metadata document, checked against the
    // server's OAuth metadata on 2026-12-17.
    url: "https://mcp.klaviyo.com/mcp",
    auth: "oauth",
    docs: "https://developers.klaviyo.com/en/docs/connect_to_the_klaviyo_mcp_server",
    capabilities:
      "look up campaign and flow performance, metrics, lists, segments and catalog items",
    // Remote reads from https://developers.klaviyo.com/en/docs/klaviyo_mcp_server_available_tools
    // on 2026-12-17. Profiles, individual events, messages, secret metadata and exports ask.
    readOnly: new Set([
      "get_campaign_report",
      "get_flow_report",
      "get_flows",
      "get_flow",
      "get_metrics",
      "get_metric",
      "get_lists",
      "get_list",
      "get_segments",
      "get_segment",
      "get_catalog_items",
      "get_catalog_item",
      "get_catalog_categories",
      "get_catalog_category",
    ]),
  },
  "coda-docs": {
    name: "Superhuman Docs",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on 2026-12-17.
    // Each member connects their own account because it can read their private docs.
    url: "https://docs.superhuman.com/apis/mcp",
    auth: "oauth",
    tokenEndpointAuthMethod: "client_secret_post",
    private: true,
    aliases: ["coda.io", "coda docs", "superhuman docs"],
    docs: "https://help.superhuman.com/hc/en-us/articles/46210076980365-Connect-to-the-Superhuman-Docs-MCP",
    capabilities: "find documents and look up page outlines and table structure",
    // Reads from https://coda.io/resources/mcp/tools-and-endpoints on 2026-12-17.
    // Personal notifications, page bodies, formula evaluation and writes ask.
    readOnly: new Set([
      "search",
      "url_convert",
      "document_outline",
      "page_describe",
      "schema_explain",
    ]),
  },
  "hex-tech": {
    name: "Hex",
    // OAuth with dynamic registration, checked against the server's OAuth metadata on 2026-12-17.
    // A member's connection can access their own projects and Threads.
    url: "https://app.hex.tech/mcp",
    auth: "oauth",
    private: true,
    aliases: ["hex.tech", "hex analytics"],
    docs: "https://learn.hex.tech/docs/api-integrations/mcp-server",
    capabilities: "find projects and read project metadata",
    // Reads from https://learn.hex.tech/docs/api-integrations/mcp-server on 2026-12-17.
    // Threads, notebook contents and outputs, data connections and code execution ask.
    readOnly: new Set(["search_projects", "get_project"]),
  },
  "make-com": {
    name: "Make",
    url: "https://mcp.make.com/v2",
    auth: "oauth",
    tokenEndpointAuthMethod: "client_secret_post",
    private: true,
    docs: "https://help.make.com/make-mcp-server",
    aliases: ["make.com"],
    capabilities: "run your scenarios and manage them on paid plans",
    // Make does not publish its tool names, so every tool asks by default.
    readOnly: new Set(),
  },
  framer: {
    name: "Framer",
    url: "https://mcp.framer.com/mcp",
    auth: "oauth",
    private: true,
    docs: "https://www.framer.com/help/articles/getting-started-with-framer-mcp/",
    capabilities: "work with your site pages, layouts and CMS content",
    // Framer does not publish its tool names, so every tool asks by default.
    readOnly: new Set(),
  },
};

/** The clients one workspace may use: those without a workspace list, or whose list names it. */
export function oauthClientsFor(clients: McpOAuthClients, workspace: string): McpOAuthClients {
  return Object.fromEntries(
    Object.entries(clients).filter(
      ([, client]) => !client.workspaces || client.workspaces.includes(workspace),
    ),
  );
}

/** Why a preset can't connect on this deployment: its vendor's client variables aren't set. */
export function presetNotSetUp(preset: McpPreset, clients: McpOAuthClients) {
  const { name, oauthClient } = mcpPresets[preset];
  if (!oauthClient || clients[oauthClient.vendor]) return;
  const { vendor, clientId, clientSecret } = mcpOAuthClientVars[oauthClient.vendor];
  return `${name} isn't set up on this deployment. Ask the operator to register an OAuth app with ${vendor} and set ${clientId} and ${clientSecret}.`;
}

/** Words that name each preset in requests: its key and aliases. */
function presetWords(preset: McpPreset) {
  return [preset, ...(mcpPresets[preset].aliases ?? [])];
}

/** A name to show users when explaining how to select a preset in a request. */
export function presetMention(preset: McpPreset): string {
  const { name, aliases } = mcpPresets[preset];
  return presetWords(preset).includes(name.toLowerCase()) ? name : (aliases?.[0] ?? preset);
}

/** The preset a word names, by key or alias, ignoring case. */
export function findMcpPreset(word: string): McpPreset | undefined {
  const normalized = word.toLowerCase();
  return mcpPreset.options.find((preset) => presetWords(preset).includes(normalized));
}

/** Every key and alias, for reserved names. */
export const mcpPresetWords: readonly string[] = mcpPreset.options.flatMap(presetWords);

const usePrefix = "(?<![\\p{L}\\p{N}_-])use\\s+";
const explicitUse = new RegExp(usePrefix + "\\S", "iu");

function mentionsAlias(text: string, alias: string, explicit: boolean) {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A domain names the vendor, its subdomains included, but never a longer or look-alike host.
  const domain = alias.includes(".");
  const wordStart = domain ? "(?<![\\p{L}\\p{N}_-])" : "(?<![\\p{L}\\p{N}_])";
  const wordEnd = domain ? "(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])" : "(?![\\p{L}\\p{N}_])";
  const start = explicit ? usePrefix : wordStart;
  const end = explicit && !domain ? "(?![\\p{L}\\p{N}_-])" : wordEnd;
  return new RegExp(start + escaped + end, "iu").test(text);
}

export function couldSelectMcpConnection(text: string) {
  return explicitUse.test(text) || mcpPresetWords.some((word) => mentionsAlias(text, word, false));
}

export function selectConnections<
  T extends { readonly name: string; readonly preset: McpPreset | null },
>(text: string, connections: readonly T[]): T[] {
  return connections.filter(({ name, preset }) =>
    preset
      ? presetWords(preset).some((word) => mentionsAlias(text, word, false))
      : mentionsAlias(text, name, true),
  );
}
