import type { McpPresetDefinition } from "./preset-definition.js";

/** Presets for site, marketing, finance, support and work apps. Checked on 2026-12-29 (ADR 0030). */
export const businessPresets = {
  webflow: {
    name: "Webflow",
    // Webflow does not publish its tool names, so every tool asks.
    url: "https://mcp.webflow.com/mcp",
    auth: "oauth",
    private: true,
    docs: "https://developers.webflow.com/mcp/reference/overview",
    capabilities: "work with your sites, pages, elements and CMS content",
    readOnly: new Set(),
  },
  wix: {
    name: "Wix",
    // Wix does not publish its tool names, so every tool asks.
    url: "https://mcp.wix.com/mcp",
    auth: "oauth",
    private: true,
    aliases: ["wix.com"],
    docs: "https://dev.wix.com/docs/api-reference/articles/ai-tools/wix-mcp/about-the-wix-mcp",
    capabilities: "search Wix docs, and work with your sites",
    readOnly: new Set(),
  },
  paypal: {
    name: "PayPal",
    // The docs also list /http, which answered 404 on 2026-12-29; /mcp serves the OAuth
    // challenge. PayPal
    // publishes no tool names, so every tool asks.
    url: "https://mcp.paypal.com/mcp",
    auth: "oauth",
    private: true,
    docs: "https://developer.paypal.com/ai-tools/mcp-server",
    capabilities: "work with invoices, orders and other PayPal account data",
    readOnly: new Set(),
  },
  typeform: {
    name: "Typeform",
    // Tools needing only a read scope in https://www.typeform.com/developers/mcp/tools/, without
    // contacts and domains. EU accounts connect https://api.eu.typeform.com/mcp by URL.
    url: "https://api.typeform.com/mcp",
    auth: "oauth",
    docs: "https://www.typeform.com/developers/mcp/",
    capabilities: "look up forms, responses, insights, themes and workspaces",
    readOnly: new Set([
      "accounts-list_accounts",
      "workspaces-list_workspaces",
      "forms-public_get_form",
      "forms-public_list_forms",
      "forms-public_preview_form",
      "themes-public_list_themes",
      "themes-get_theme",
      "responses-public_list_responses",
      "insights-public_discover",
      "insights-public_aggregate",
      "insights-public_timeseries",
      "insights-public_toplist",
      "insights-public_list",
    ]),
  },
  luma: {
    name: "Luma",
    // Signs in with a client ID metadata document only, so it needs a public HTTPS address. Luma
    // publishes no tool names, so every tool asks.
    url: "https://mcp.luma.com",
    auth: "oauth",
    private: true,
    aliases: ["lu.ma", "luma.com"],
    docs: "https://help.luma.com/p/mcp",
    capabilities: "look up events and manage the ones you host",
    readOnly: new Set(),
  },
  "mercury-bank": {
    name: "Mercury",
    // Read tools from https://mercury.com/mcp.md, limited to bookkeeping. Recipients, cards,
    // statements
    // and webhooks ask, like every payment request and change.
    url: "https://mcp.mercury.com/mcp",
    auth: "oauth",
    private: true,
    aliases: ["mercury bank", "mercury.com"],
    docs: "https://docs.mercury.com/docs/supported-tools-on-mercury-mcp",
    capabilities: "look up bank transactions, cash flow, invoices and budgets",
    readOnly: new Set([
      "getCurrentDate",
      "getAccounts",
      "getAccount",
      "getCashflowSummary",
      "listTransactions",
      "getTransaction",
      "listCategories",
      "listInvoices",
      "getInvoice",
      "listCustomers",
      "getCustomer",
      "listBudgets",
      "getBudget",
      "getOrganization",
    ]),
  },
  brex: {
    name: "Brex",
    // Tools without the Write mark in the docs, limited to spend records. Card, shipping,
    // banking and
    // audit tools ask. An account admin accepts Brex's API terms first.
    url: "https://api.brex.com/mcp",
    auth: "oauth",
    private: true,
    docs: "https://developer.brex.com/docs/mcp",
    capabilities: "look up expenses, bills, vendors, budgets and spend limits",
    readOnly: new Set([
      "get_user_myself",
      "list_departments",
      "list_cost_centers",
      "get_expense_by_id",
      "list_expenses",
      "list_expense_categories",
      "list_merchants",
      "list_expense_policies",
      "get_expense_policy",
      "list_spend_limits",
      "get_spend_limit_by_id",
      "list_bills",
      "get_bill_by_id",
      "list_vendors",
      "get_vendor_by_id",
      "query_expense_analytics",
    ]),
  },
  slite: {
    name: "Slite",
    // The tools in `docs` that only get, list, read or search. `ask-slite`, the agent and every
    // edit ask.
    url: "https://api.slite.com/mcp",
    auth: "oauth",
    docs: "https://slite.com/help/oXj1LxWD_9C16R/Slite-MCP-Tools",
    capabilities: "search and read docs, comments and channels",
    readOnly: new Set([
      "get-note",
      "get-note-children",
      "get-note-history",
      "get-note-version",
      "get-comment-thread-on-note",
      "list-comment-threads",
      "read-thread",
      "read-change-request",
      "search-notes",
      "search-users",
      "search-user-groups",
      "get-user",
      "get-user-group",
      "list-channels",
      "list-recently-edited-notes",
    ]),
  },
  "customer-io": {
    name: "Customer.io",
    // `cio_read_api` sends only GET requests; `cio_write_api` and `cio_delete_api` ask. A
    // workspace
    // admin turns on MCP first.
    url: "https://mcp.customer.io/mcp",
    auth: "oauth",
    aliases: ["customer.io"],
    docs: "https://docs.customer.io/ai/mcp/get-started/",
    capabilities: "look up campaigns, people, segments and reports through Customer.io's API",
    readOnly: new Set([
      "cio_read_api",
      "cio_schema",
      "cio_prime",
      "cio_skills_list",
      "cio_skills_read",
      "cio_auth_status",
    ]),
  },
  zapier: {
    name: "Zapier",
    // Zapier keeps OAuth for listed clients and gives others a connection token. Tools that
    // https://docs.zapier.com/mcp/overview/how-tools-work describes as reads; writes and setup
    // ask.
    url: "https://mcp.zapier.com/api/v1/connect",
    auth: "bearer",
    private: true,
    docs: "https://docs.zapier.com/mcp/get-started/authentication",
    key: {
      label: "Zapier connection token",
      help: "At mcp.zapier.com, add an MCP server, choose Other and copy its token.",
    },
    capabilities: "use the app actions you have enabled in Zapier",
    readOnly: new Set([
      "inspect_zapier_actions",
      "discover_zapier_actions",
      "execute_zapier_read_action",
      "list_zapier_connections",
      "list_zapier_skills",
      "get_zapier_skill",
    ]),
  },
  "instantly-ai": {
    name: "Instantly",
    // Instantly publishes no tool list, so every tool asks.
    url: "https://mcp.instantly.ai/mcp",
    auth: "oauth",
    aliases: ["instantly.ai"],
    docs: "https://developer.instantly.ai/mcp/introduction",
    capabilities: "work with email campaigns, leads and analytics",
    readOnly: new Set(),
  },
  "meta-ads": {
    name: "Meta Ads",
    // Takes an access token as a bearer key: the OAuth route needs the customer's own Meta app.
    // Reads
    // from the tool pages beside `docs`; creating, updating and activating ads ask.
    url: "https://mcp.facebook.com/ads",
    auth: "bearer",
    aliases: ["meta ads", "facebook ads"],
    docs: "https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-get-started",
    key: {
      label: "Meta access token",
      help: "Create a system user token with the Employee role and ads read access, in Meta Business settings.",
    },
    capabilities: "look up ad accounts, campaigns, creatives and performance insights",
    readOnly: new Set([
      "ads_get_ad_accounts",
      "ads_get_ad_entities",
      "ads_get_creatives",
      "ads_get_creative_ads",
      "ads_get_ad_preview",
      "ads_get_ad_images",
      "ads_get_ad_videos",
      "ads_get_field_context",
      "ads_get_opportunity_score",
      "ads_insights_advertiser_context",
      "ads_insights_anomaly_signal",
      "ads_insights_auction_ranking_benchmarks",
      "ads_insights_industry_benchmark",
      "ads_insights_performance_trend",
      "ads_library_search",
    ]),
  },
  semrush: {
    name: "Semrush",
    // Semrush publishes no tool names, so every tool asks. Calls use the account's API units.
    url: "https://mcp.semrush.com/v2/mcp",
    auth: "oauth",
    docs: "https://developer.semrush.com/api/v4/semrush-mcp/server-setup",
    capabilities: "research keywords, domains and traffic with your Semrush plan",
    readOnly: new Set(),
  },
  ahrefs: {
    name: "Ahrefs",
    // Ahrefs publishes tool groups, not tool names, so every tool asks. Calls use the plan's API
    // units.
    url: "https://api.ahrefs.com/mcp/mcp",
    auth: "oauth",
    docs: "https://docs.ahrefs.com/mcp/docs/introduction",
    capabilities: "research backlinks, keywords and site performance with your Ahrefs plan",
    readOnly: new Set(),
  },
  "gusto-payroll": {
    name: "Gusto",
    // Gusto publishes no tool names, so every tool asks. The member needs admin permission in
    // Gusto.
    url: "https://mcp.api.gusto.com",
    auth: "oauth",
    private: true,
    aliases: ["gusto.com", "gusto payroll"],
    docs: "https://gusto.com/product/integrations/gusto-mcp",
    capabilities: "look up payroll, team and company records",
    readOnly: new Set(),
  },
  "help-scout": {
    name: "Help Scout",
    // Each member connects their own user. Help Scout publishes no tool names, so every tool
    // asks.
    url: "https://mcp.helpscout.net/mcp",
    auth: "oauth",
    private: true,
    aliases: ["help scout", "helpscout"],
    docs: "https://docs.helpscout.com/article/1779-connect-your-ai-agent-with-help-scout-to-search-conversations-and-pull-reports",
    capabilities: "search conversations, customers, reports and Docs articles",
    readOnly: new Set(),
  },
  "clay-gtm": {
    name: "Clay",
    // Clay publishes no tool list, and lookups spend workspace credits, so every tool asks.
    url: "https://api.clay.com/v3/mcp",
    auth: "oauth",
    aliases: ["clay.com"],
    docs: "https://university.clay.com/docs/connect-to-clay-mcp",
    capabilities: "find and enrich companies and contacts",
    readOnly: new Set(),
  },
  "pylon-support": {
    name: "Pylon",
    // Read tools in `docs`, limited to support records. Messages sent, changes and settings ask.
    // EU
    // workspaces connect https://mcp.eu.usepylon.com by URL.
    url: "https://mcp.usepylon.com",
    auth: "oauth",
    aliases: ["usepylon.com"],
    docs: "https://docs.usepylon.com/pylon-docs/integrations/pylon-mcp",
    capabilities: "look up support issues, accounts, contacts and help articles",
    readOnly: new Set([
      "search_issues",
      "get_issue",
      "get_issue_messages",
      "get_issue_statuses",
      "search_accounts",
      "get_account",
      "search_contacts",
      "get_contact",
      "search_users",
      "get_me",
      "search_teams",
      "get_team",
      "list_knowledge_bases",
      "search_articles",
      "get_article",
    ]),
  },
  jotform: {
    name: "Jotform",
    // Jotform's tool list does not mark reads, so every tool asks.
    url: "https://mcp.jotform.com",
    auth: "oauth",
    private: true,
    docs: "https://www.jotform.com/developers/mcp/",
    capabilities: "work with forms and submissions",
    readOnly: new Set(),
  },
  "tally-forms": {
    name: "Tally",
    // Tally publishes no tool names, so every tool asks.
    url: "https://api.tally.so/mcp",
    auth: "oauth",
    aliases: ["tally.so"],
    docs: "https://developers.tally.so/api-reference/mcp",
    capabilities: "work with forms and submissions",
    readOnly: new Set(),
  },
  beehiiv: {
    name: "beehiiv",
    // beehiiv publishes no tool names, so every tool asks.
    url: "https://mcp.beehiiv.com/mcp",
    auth: "oauth",
    docs: "https://www.beehiiv.com/support/article/39255979546263-getting-started-with-the-beehiiv-mcp",
    capabilities: "review your newsletter, subscribers and growth",
    readOnly: new Set(),
  },
  basecamp: {
    name: "Basecamp",
    // Basecamp publishes no tool names, so every tool asks.
    url: "https://mcp.basecamp.com/mcp",
    auth: "oauth",
    docs: "https://basecamp.com/agents",
    capabilities: "work with projects, to-dos and messages",
    readOnly: new Set(),
  },
  "fathom-notetaker": {
    name: "Fathom",
    // Meetings are personal. Fathom publishes no tool names, so every tool asks.
    url: "https://api.fathom.ai/mcp",
    auth: "oauth",
    private: true,
    aliases: ["fathom.video", "fathom.ai"],
    docs: "https://developers.fathom.ai/mcp-docs",
    capabilities: "search and read your meeting recordings and notes",
    readOnly: new Set(),
  },
  lucidchart: {
    name: "Lucid",
    // Lucid publishes no tool names, so every tool asks.
    url: "https://mcp.lucid.app/mcp",
    auth: "oauth",
    private: true,
    aliases: ["lucid.app"],
    docs: "https://help.lucid.co/hc/en-us/articles/42578801807508-Integrate-Lucid-with-AI-tools-using-the-Lucid-MCP-server",
    capabilities: "find and work with Lucid documents and diagrams",
    readOnly: new Set(),
  },
  contentful: {
    name: "Contentful",
    // Contentful's tool list does not mark reads, so every tool asks. A space admin installs its
    // MCP app.
    url: "https://mcp.contentful.com/mcp",
    auth: "oauth",
    docs: "https://www.contentful.com/developers/docs/tools/mcp-server/",
    capabilities: "work with content, content types and assets",
    readOnly: new Set(),
  },
  "sanity-io": {
    name: "Sanity",
    // Sanity's tool list does not mark reads, so every tool asks.
    url: "https://mcp.sanity.io",
    auth: "oauth",
    aliases: ["sanity.io"],
    docs: "https://www.sanity.io/docs/ai/mcp-server",
    capabilities: "work with content, schemas and datasets",
    readOnly: new Set(),
  },
  "paddle-billing": {
    name: "Paddle",
    // Paddle's tools run code against its whole API, so every tool asks.
    url: "https://mcp.paddle.com/mcp",
    auth: "oauth",
    aliases: ["paddle.com"],
    docs: "https://developer.paddle.com/sdks/ai/paddle-mcp",
    capabilities: "look up and manage billing through Paddle's API",
    readOnly: new Set(),
  },
  "resend-email": {
    name: "Resend",
    // Resend publishes no tool names, so every tool asks.
    url: "https://mcp.resend.com/mcp",
    auth: "oauth",
    aliases: ["resend.com"],
    docs: "https://resend.com/docs/mcp-server",
    capabilities: "work with emails, contacts and broadcasts",
    readOnly: new Set(),
  },
  brevo: {
    name: "Brevo",
    // Brevo publishes no tool names, so every tool asks.
    url: "https://mcp.brevo.com/v1/brevo/mcp",
    auth: "oauth",
    docs: "https://developers.brevo.com/docs/mcp-protocol",
    capabilities: "work with contacts, campaigns and CRM records",
    readOnly: new Set(),
  },
} satisfies Record<string, McpPresetDefinition>;
