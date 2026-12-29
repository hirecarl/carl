import { describe, expect, it } from "vitest";
import { decideToolPolicy } from "../tool-policy.js";
import {
  couldSelectMcpConnection,
  findMcpPreset,
  mcpPreset,
  mcpPresets,
  oauthClientsFor,
  presetNotSetUp,
  selectConnections,
} from "./presets.js";

/** Vendors that publish no tool names, or don't say which only read: every tool asks. */
const unpublishedTools: ReadonlySet<string> = new Set([
  "make-com",
  "framer",
  "webflow",
  "wix",
  "paypal",
  "luma",
  "instantly-ai",
  "semrush",
  "ahrefs",
  "gusto-payroll",
  "help-scout",
  "clay-gtm",
  "jotform",
  "tally-forms",
  "beehiiv",
  "basecamp",
  "fathom-notetaker",
  "lucidchart",
  "contentful",
  "sanity-io",
  "paddle-billing",
  "resend-email",
  "brevo",
  "netlify",
  "railway-app",
  "prisma",
  "postman-api",
  "launchdarkly",
  "shortcut-app",
]);

describe("MCP presets", () => {
  it.each(mcpPreset.options)(
    "%s points at a vendor HTTPS endpoint and uses the expected default Auto policy",
    (preset) => {
      const { url, auth, key, docs, readOnly } = mcpPresets[preset];
      expect(new URL(url).protocol).toBe("https:");
      expect(new URL(docs).protocol).toBe("https:");
      if (unpublishedTools.has(preset)) {
        expect(readOnly.size).toBe(0);
      } else {
        expect(readOnly.size).toBeGreaterThan(0);
      }
      // Bearer presets explain which key to paste; OAuth presets never show a key form.
      expect(key !== undefined).toBe(auth === "bearer");
    },
  );

  it("declares each vendor's auth and endpoint", () => {
    const summary = Object.fromEntries(
      mcpPreset.options.map((preset) => [
        preset,
        [mcpPresets[preset].auth, mcpPresets[preset].url],
      ]),
    );
    expect(summary).toEqual({
      linear: ["oauth", "https://mcp.linear.app/mcp"],
      tavily: ["bearer", "https://mcp.tavily.com/mcp/"],
      github: ["bearer", "https://api.githubcopilot.com/mcp/readonly"],
      notion: ["oauth", "https://mcp.notion.com/mcp"],
      stripe: ["bearer", "https://mcp.stripe.com"],
      atlassian: ["oauth", "https://mcp.atlassian.com/v2/mcp"],
      sentry: ["oauth", "https://mcp.sentry.dev/mcp"],
      posthog: ["oauth", "https://mcp.posthog.com/mcp"],
      granola: ["oauth", "https://mcp.granola.ai/mcp"],
      intercom: ["oauth", "https://mcp.intercom.com/mcp"],
      hubspot: ["oauth", "https://mcp.hubspot.com/"],
      asana: ["oauth", "https://mcp.asana.com/v2/mcp"],
      gmail: ["oauth", "https://gmailmcp.googleapis.com/mcp/v1self"],
      "google-calendar": ["oauth", "https://calendarmcp.googleapis.com/mcp/v1self"],
      "google-drive": ["oauth", "https://drivemcp.googleapis.com/mcp/v1self"],
      clickup: ["oauth", "https://mcp.clickup.com/mcp"],
      "monday-com": ["oauth", "https://mcp.monday.com/mcp"],
      airtable: ["oauth", "https://mcp.airtable.com/mcp"],
      attio: ["oauth", "https://mcp.attio.com/mcp"],
      vercel: ["oauth", "https://mcp.vercel.com"],
      amplitude: ["oauth", "https://mcp.amplitude.com/mcp"],
      mixpanel: ["oauth", "https://mcp.mixpanel.com/mcp"],
      supabase: ["oauth", "https://mcp.supabase.com/mcp"],
      neon: ["oauth", "https://mcp.neon.tech/mcp"],
      miro: ["oauth", "https://mcp.miro.com/"],
      todoist: ["oauth", "https://ai.todoist.net/mcp"],
      "close-crm": ["oauth", "https://mcp.close.com/mcp"],
      pipedrive: ["oauth", "https://mcp.pipedrive.ai/mcp"],
      fireflies: ["oauth", "https://api.fireflies.ai/mcp"],
      calendly: ["oauth", "https://mcp.calendly.com"],
      cloudflare: ["oauth", "https://mcp.cloudflare.com/mcp?codemode=false"],
      gitlab: ["oauth", "https://gitlab.com/api/v4/mcp"],
      "incident-io": ["oauth", "https://mcp.incident.io/mcp"],
      "plain-support": ["oauth", "https://mcp.plain.com/mcp"],
      "apollo-io": ["oauth", "https://mcp.apollo.io/mcp"],
      klaviyo: ["oauth", "https://mcp.klaviyo.com/mcp"],
      "coda-docs": ["oauth", "https://docs.superhuman.com/apis/mcp"],
      "hex-tech": ["oauth", "https://app.hex.tech/mcp"],
      "make-com": ["oauth", "https://mcp.make.com/v2"],
      framer: ["oauth", "https://mcp.framer.com/mcp"],
      "google-docs": ["oauth", "https://docsmcp.googleapis.com/mcp/v1self"],
      "google-sheets": ["oauth", "https://sheetsmcp.googleapis.com/mcp/v1self"],
      "google-slides": ["oauth", "https://slidesmcp.googleapis.com/mcp/v1self"],
      bigquery: ["oauth", "https://bigquery.googleapis.com/mcp"],
      webflow: ["oauth", "https://mcp.webflow.com/mcp"],
      wix: ["oauth", "https://mcp.wix.com/mcp"],
      paypal: ["oauth", "https://mcp.paypal.com/mcp"],
      typeform: ["oauth", "https://api.typeform.com/mcp"],
      luma: ["oauth", "https://mcp.luma.com"],
      "mercury-bank": ["oauth", "https://mcp.mercury.com/mcp"],
      brex: ["oauth", "https://api.brex.com/mcp"],
      slite: ["oauth", "https://api.slite.com/mcp"],
      "customer-io": ["oauth", "https://mcp.customer.io/mcp"],
      zapier: ["bearer", "https://mcp.zapier.com/api/v1/connect"],
      "instantly-ai": ["oauth", "https://mcp.instantly.ai/mcp"],
      "meta-ads": ["bearer", "https://mcp.facebook.com/ads"],
      semrush: ["oauth", "https://mcp.semrush.com/v2/mcp"],
      ahrefs: ["oauth", "https://api.ahrefs.com/mcp/mcp"],
      "gusto-payroll": ["oauth", "https://mcp.api.gusto.com"],
      "help-scout": ["oauth", "https://mcp.helpscout.net/mcp"],
      "clay-gtm": ["oauth", "https://api.clay.com/v3/mcp"],
      "pylon-support": ["oauth", "https://mcp.usepylon.com"],
      jotform: ["oauth", "https://mcp.jotform.com"],
      "tally-forms": ["oauth", "https://api.tally.so/mcp"],
      beehiiv: ["oauth", "https://mcp.beehiiv.com/mcp"],
      basecamp: ["oauth", "https://mcp.basecamp.com/mcp"],
      "fathom-notetaker": ["oauth", "https://api.fathom.ai/mcp"],
      lucidchart: ["oauth", "https://mcp.lucid.app/mcp"],
      contentful: ["oauth", "https://mcp.contentful.com/mcp"],
      "sanity-io": ["oauth", "https://mcp.sanity.io"],
      "paddle-billing": ["oauth", "https://mcp.paddle.com/mcp"],
      "resend-email": ["oauth", "https://mcp.resend.com/mcp"],
      brevo: ["oauth", "https://mcp.brevo.com/v1/brevo/mcp"],
      datadog: ["bearer", "https://mcp.datadoghq.com/v1/mcp"],
      grafana: ["oauth", "https://mcp.grafana.com/mcp"],
      netlify: ["oauth", "https://mcp.netlify.com/mcp"],
      "railway-app": ["oauth", "https://mcp.railway.com"],
      planetscale: ["oauth", "https://mcp.pscale.dev/mcp/planetscale"],
      prisma: ["oauth", "https://mcp.prisma.io/mcp"],
      buildkite: ["oauth", "https://mcp.buildkite.com/mcp"],
      "honeycomb-io": ["oauth", "https://mcp.honeycomb.io/mcp"],
      "axiom-co": ["oauth", "https://mcp.axiom.co/mcp"],
      "better-stack": ["oauth", "https://mcp.betterstack.com"],
      "postman-api": ["oauth", "https://mcp.postman.com/mcp"],
      launchdarkly: ["oauth", "https://mcp.launchdarkly.com/mcp"],
      "shortcut-app": ["oauth", "https://mcp.shortcut.com/mcp"],
    });
  });

  it("finds presets by key or alias, ignoring case", () => {
    expect(findMcpPreset("Notion")).toBe("notion");
    expect(findMcpPreset("JIRA")).toBe("atlassian");
    expect(findMcpPreset("confluence")).toBe("atlassian");
    expect(findMcpPreset("GCal")).toBe("google-calendar");
    expect(findMcpPreset("salesforce")).toBeUndefined();
    expect(findMcpPreset("Google Sheets")).toBe("google-sheets");
  });

  it("selects a preset connection when a request names the product it covers", () => {
    const connections = [
      { name: "Atlassian", preset: "atlassian" },
      { name: "GitHub", preset: "github" },
    ] as const;
    expect(couldSelectMcpConnection("what's blocking the Jira release?")).toBe(true);
    expect(selectConnections("summarize the Confluence runbook", connections)).toEqual([
      connections[0],
    ]);
    expect(selectConnections("open pull requests on GitHub", connections)).toEqual([
      connections[1],
    ]);
    expect(selectConnections("jiraffe notes", connections)).toEqual([]);
    expect(couldSelectMcpConnection("what did we agree in Granola yesterday?")).toBe(true);
    expect(couldSelectMcpConnection("top Sentry errors since the release")).toBe(true);
  });

  it("matches monday.com by its domain, never the weekday", () => {
    const connections = [
      { name: "monday.com", preset: "monday-com" },
      { name: "Linear", preset: "linear" },
    ] as const;
    expect(findMcpPreset("monday")).toBeUndefined();
    expect(selectConnections("every Monday, post the Linear cycle summary", connections)).toEqual([
      connections[1],
    ]);
    // Slack sends a typed domain as a link.
    expect(
      selectConnections("which <http://monday.com|monday.com> items are overdue?", connections),
    ).toEqual([connections[0]]);
  });
  it("matches Close by name with CRM or its domain, never the verb", () => {
    const connections = [
      { name: "Close", preset: "close-crm" },
      { name: "Linear", preset: "linear" },
    ] as const;
    expect(findMcpPreset("close")).toBeUndefined();
    expect(selectConnections("close the Linear issue once it ships", connections)).toEqual([
      connections[1],
    ]);
    expect(selectConnections("which Close CRM leads went quiet?", connections)).toEqual([
      connections[0],
    ]);
    expect(
      selectConnections("open opportunities in <http://close.com|close.com>", connections),
    ).toEqual([connections[0]]);
  });

  it("keeps Todoist, Calendly, Granola and Fireflies private to the member who connects them", () => {
    expect(mcpPresets.todoist.private).toBe(true);
    expect(mcpPresets.calendly.private).toBe(true);
    expect(mcpPresets.granola.private).toBe(true);
    expect(mcpPresets.fireflies.private).toBe(true);
  });

  it.each([
    ["plain-support", "Plain", "plain.com", "write this in plain English"],
    ["hex-tech", "Hex", "Hex Analytics", "convert this value to hex"],
    ["apollo-io", "Apollo", "apollo.io", "summarize the Apollo mission"],
    ["incident-io", "incident.io", "incident.io", "review the last incident"],
    ["coda-docs", "Superhuman Docs", "coda.io", "write a coda for this story"],
  ] as const)("matches %s by its product name or domain", (preset, name, alias, unrelated) => {
    const connections = [{ name, preset }];
    expect(findMcpPreset(alias)).toBe(preset);
    expect(selectConnections(`show updates from ${alias}`, connections)).toEqual(connections);
    expect(selectConnections(unrelated, connections)).toEqual([]);
  });

  it("selects Make only by its preset key or domain", () => {
    const connections = [{ name: "Make", preset: mcpPreset.enum["make-com"] }];
    expect(findMcpPreset("make")).toBeUndefined();
    for (const name of ["make-com", "Make.com"]) {
      expect(findMcpPreset(name)).toBe("make-com");
      expect(selectConnections(`run a scenario in ${name}`, connections)).toEqual(connections);
    }
    for (const request of ["make a chart", "make me a report"]) {
      expect(couldSelectMcpConnection(request)).toBe(false);
      expect(selectConnections(request, connections)).toEqual([]);
    }
  });

  it.each([
    "a shortcut",
    "lumps of clay",
    "resend that",
    "instantly",
    "with gusto",
    "by the railway",
  ])("does not read the everyday words in %s as a preset", (text) => {
    expect(couldSelectMcpConnection(text)).toBe(false);
  });

  it("keeps sign-ins to bank, payment, payroll and Google accounts private", () => {
    for (const preset of [
      "paypal",
      "mercury-bank",
      "brex",
      "gusto-payroll",
      "google-docs",
    ] as const)
      expect(mcpPresets[preset].private).toBe(true);
  });

  it.each([
    ["make.com", true],
    ["www.make.com", true],
    ["https://eu1.make.com/x", true],
    ["<https://eu1.MAKE.COM/x|Open the scenario>", true],
    ["make.com.", true],
    ["https://make.com:8443/x", true],
    ["notmake.com", false],
    ["my-make.com", false],
    ["www.my-make.com", false],
    ["make.com.au", false],
    ["make.com-foo.net", false],
    ["make.community", false],
  ])("matches %s as a Make hostname (%s)", (host, matches) => {
    const connections = [{ name: "Make", preset: mcpPreset.enum["make-com"] }];
    const request = `Check scenarios on ${host}`;
    expect(selectConnections(request, connections)).toEqual(matches ? connections : []);
    expect(couldSelectMcpConnection(request)).toBe(matches);
  });

  it.each([
    ["plain-support", "plain.com"],
    ["apollo-io", "apollo.io"],
    ["hex-tech", "hex.tech"],
    ["coda-docs", "coda.io"],
    ["incident-io", "incident.io"],
  ] as const)("matches %s on its domain and subdomains", (preset, domain) => {
    const connections = [{ name: preset, preset }];
    const matches = `Check https://app.${domain}/recent`;
    const other = `Check https://app.${domain}.example/recent`;
    expect(selectConnections(matches, connections)).toEqual(connections);
    expect(couldSelectMcpConnection(matches)).toBe(true);
    expect(selectConnections(other, connections)).toEqual([]);
    expect(couldSelectMcpConnection(other)).toBe(false);
  });

  it("uses private connections for Apollo, Superhuman Docs and Hex", () => {
    expect(findMcpPreset("Coda Docs")).toBe("coda-docs");
    expect(findMcpPreset("Superhuman Docs")).toBe("coda-docs");
    expect(mcpPresets["apollo-io"].private).toBe(true);
    expect(mcpPresets["coda-docs"].private).toBe(true);
    expect(mcpPresets["hex-tech"].private).toBe(true);
  });

  it("lets workspace admins share Cloudflare account access", () => {
    expect(mcpPresets.cloudflare.private).toBeUndefined();
    expect(presetNotSetUp("cloudflare", {})).toBeUndefined();
  });
});

describe("presets with a pre-registered OAuth client", () => {
  it("say plainly when this deployment hasn't set the vendor's variables", () => {
    const google = { clientId: "fixture-id", clientSecret: "fixture-secret" };
    expect(presetNotSetUp("gmail", { google })).toBeUndefined();
    expect(presetNotSetUp("linear", {})).toBeUndefined();
    expect(presetNotSetUp("google-drive", { hubspot: google })).toBe(
      "Google Drive isn't set up on this deployment. Ask the operator to register an OAuth app with Google and set MCP_GOOGLE_CLIENT_ID and MCP_GOOGLE_CLIENT_SECRET.",
    );
    expect(presetNotSetUp("asana", {})).toContain(
      "MCP_ASANA_CLIENT_ID and MCP_ASANA_CLIENT_SECRET",
    );
    expect(presetNotSetUp("hubspot", {})).toContain("MCP_HUBSPOT_CLIENT_ID");
  });

  it("keep Google's personal data private and ask only for the documented scopes", () => {
    for (const preset of [
      "gmail",
      "google-calendar",
      "google-drive",
      "google-docs",
      "google-sheets",
      "google-slides",
      "bigquery",
    ] as const) {
      const { private: personal, oauthClient } = mcpPresets[preset];
      expect(personal).toBe(true);
      expect(oauthClient?.params).toEqual({ access_type: "offline", prompt: "consent" });
      expect(oauthClient?.scopes?.join(" ")).not.toContain("https://mail.google.com/");
    }
    expect(mcpPresets.hubspot.private).toBeUndefined();
    expect(mcpPresets.asana.oauthClient).toEqual({ vendor: "asana" });
  });
});

describe("preset tool policy defaults", () => {
  const tool = { destructiveHint: false, usableSchema: true, access: null } as const;
  const clean = { readUntrusted: false };

  it.each([
    ["github", "search_issues", "auto"],
    ["github", "pull_request_read", "auto"],
    ["github", "create_pull_request", "ask"],
    ["notion", "notion-fetch", "auto"],
    ["notion", "notion-update-page", "ask"],
    ["stripe", "stripe_api_read", "auto"],
    ["stripe", "stripe_api_write", "ask"],
    ["stripe", "send_money", "ask"],
    ["atlassian", "searchJiraIssuesUsingJql", "auto"],
    ["atlassian", "executeRead", "auto"],
    ["atlassian", "executeWrite", "ask"],
    ["atlassian", "createJiraIssue", "ask"],
    ["sentry", "get_issue_details", "auto"],
    ["sentry", "search_issues", "auto"],
    ["sentry", "update_issue", "ask"],
    ["sentry", "analyze_issue_with_seer", "ask"],
    ["posthog", "query-trends", "auto"],
    ["posthog", "execute-sql", "auto"],
    ["posthog", "persons-list", "ask"],
    ["posthog", "feature-flag-update", "ask"],
    ["granola", "get_meeting_transcript", "auto"],
    ["granola", "share_meeting", "ask"],
    ["granola", "sign_out", "ask"],
    ["intercom", "search_conversations", "auto"],
    ["intercom", "add_internal_note", "ask"],
    ["intercom", "update_conversation", "ask"],
    ["hubspot", "search_crm_objects", "auto"],
    ["hubspot", "get_crm_objects", "auto"],
    ["hubspot", "manage_crm_objects", "ask"],
    ["hubspot", "manage_marketing_email", "ask"],
    ["asana", "get_my_tasks", "auto"],
    ["asana", "search_objects", "auto"],
    ["asana", "update_tasks", "ask"],
    ["asana", "delete_task", "ask"],
    ["gmail", "search_threads", "auto"],
    ["gmail", "get_message", "auto"],
    ["gmail", "create_draft", "ask"],
    ["gmail", "trash_thread", "ask"],
    ["google-calendar", "list_events", "auto"],
    ["google-calendar", "suggest_time", "auto"],
    ["google-calendar", "create_event", "ask"],
    ["google-calendar", "respond_to_event", "ask"],
    ["google-drive", "search_files", "auto"],
    ["google-drive", "read_file_content", "auto"],
    ["google-drive", "download_file_content", "ask"],
    ["google-drive", "update_file", "ask"],
    ["clickup", "clickup_filter_tasks", "auto"],
    ["clickup", "clickup_get_task_comments", "auto"],
    ["clickup", "clickup_update_task", "ask"],
    ["clickup", "clickup_execute_operator", "ask"],
    ["monday-com", "get_board_items_page", "auto"],
    ["monday-com", "board_insights", "auto"],
    ["monday-com", "change_item_column_values", "ask"],
    ["monday-com", "all_monday_api", "ask"],
    ["airtable", "search_records", "auto"],
    ["airtable", "list_bases", "auto"],
    ["airtable", "update_records_for_table", "ask"],
    ["airtable", "test_automation_webhook_trigger", "ask"],
    ["attio", "search-records", "auto"],
    ["attio", "query-particle-sql", "auto"],
    ["attio", "upsert-record", "ask"],
    ["attio", "merge-records", "ask"],
    ["vercel", "list_deployments", "auto"],
    ["vercel", "get_runtime_logs", "auto"],
    ["vercel", "deploy_to_vercel", "ask"],
    ["vercel", "get_project_env", "ask"],
    ["amplitude", "query_amplitude_data", "auto"],
    ["amplitude", "get_amp_user_data", "auto"],
    ["amplitude", "use_amp_dashboards", "ask"],
    ["amplitude", "manage_amp_events", "ask"],
    ["mixpanel", "Run-Query", "auto"],
    ["mixpanel", "List-Cohorts", "auto"],
    ["mixpanel", "Update-Dashboard", "ask"],
    ["mixpanel", "Delete-Cohort", "ask"],
    ["supabase", "list_tables", "auto"],
    ["supabase", "get_advisors", "auto"],
    ["supabase", "execute_sql", "ask"],
    ["supabase", "get_publishable_keys", "ask"],
    ["neon", "describe_project", "auto"],
    ["neon", "list_branches", "auto"],
    ["neon", "run_sql", "ask"],
    ["neon", "get_connection_string", "ask"],
    ["miro", "content_search", "auto"],
    ["miro", "canvas_read_as_svg", "auto"],
    ["miro", "board_share", "ask"],
    ["miro", "image_get_upload_url", "ask"],
    ["todoist", "find-tasks", "auto"],
    ["todoist", "get-overview", "auto"],
    ["todoist", "add-tasks", "ask"],
    ["todoist", "export-project", "ask"],
    ["close-crm", "find_leads", "auto"],
    ["close-crm", "fetch_meeting_transcript", "auto"],
    ["close-crm", "create_lead", "ask"],
    ["close-crm", "submit_feedback", "ask"],
    ["pipedrive", "searchDeals", "auto"],
    ["pipedrive", "getAccountContext", "auto"],
    ["pipedrive", "updateDeal", "ask"],
    ["pipedrive", "getMailThreadMessages", "ask"],
    ["fireflies", "fireflies_get_transcript", "auto"],
    ["fireflies", "fireflies_search", "auto"],
    ["fireflies", "fireflies_share_meeting", "ask"],
    ["fireflies", "fred_session_create", "ask"],
    ["calendly", "meetings-list_events", "auto"],
    ["calendly", "availability-list_user_busy_times", "auto"],
    ["calendly", "meetings-cancel_event", "ask"],
    ["calendly", "meetings-list_event_invitees", "ask"],
    ["cloudflare", "accounts_list", "auto"],
    ["cloudflare", "dns_records_list", "auto"],
    ["cloudflare", "dns_records_create", "ask"],
    ["cloudflare", "zones_get", "ask"],
    ["cloudflare", "execute", "ask"],
    ["gitlab", "list_work_items", "auto"],
    ["gitlab", "save_work_item", "ask"],
    ["gitlab", "get_artifact_file", "ask"],
    ["incident-io", "schedule_show", "auto"],
    ["incident-io", "incident_update", "ask"],
    ["incident-io", "alert_show", "ask"],
    ["plain-support", "getLabels", "auto"],
    ["plain-support", "showThread", "ask"],
    ["apollo-io", "apollo_organizations_lookup", "auto"],
    ["apollo-io", "apollo_mixed_companies_search", "ask"],
    ["apollo-io", "apollo_email_accounts_index", "ask"],
    ["klaviyo", "get_campaign_report", "auto"],
    ["klaviyo", "get_flow_message", "ask"],
    ["klaviyo", "get_download_for_event_bulk_export_job", "ask"],
    ["coda-docs", "document_outline", "auto"],
    ["coda-docs", "document_delete", "ask"],
    ["coda-docs", "notifications_list", "ask"],
    ["hex-tech", "search_projects", "auto"],
    ["hex-tech", "get_thread", "ask"],
    ["hex-tech", "run_notebook", "ask"],
    ["google-docs", "read_doc", "auto"],
    ["google-sheets", "get_spreadsheet", "auto"],
    ["google-slides", "read_presentation", "auto"],
    ["bigquery", "list_dataset_ids", "auto"],
    ["typeform", "accounts-list_accounts", "auto"],
    ["mercury-bank", "getCurrentDate", "auto"],
    ["brex", "get_user_myself", "auto"],
    ["slite", "get-note", "auto"],
    ["customer-io", "cio_read_api", "auto"],
    ["zapier", "inspect_zapier_actions", "auto"],
    ["meta-ads", "ads_get_ad_accounts", "auto"],
    ["pylon-support", "search_issues", "auto"],
    ["datadog", "search_datadog_events", "auto"],
    ["grafana", "search_dashboards", "auto"],
    ["planetscale", "list_organizations", "auto"],
    ["buildkite", "current_user", "auto"],
    ["honeycomb-io", "get_workspace_context", "auto"],
    ["axiom-co", "listDatasets", "auto"],
    ["better-stack", "monitors", "auto"],
    ["google-docs", "update_doc", "ask"],
    ["google-sheets", "update_values", "ask"],
    ["google-slides", "update_presentation", "ask"],
    ["bigquery", "execute_sql", "ask"],
    ["typeform", "forms-public_patch_form", "ask"],
    ["mercury-bank", "requestSendMoney", "ask"],
    ["brex", "create_spend_limit", "ask"],
    ["slite", "create-note", "ask"],
    ["customer-io", "cio_write_api", "ask"],
    ["zapier", "execute_zapier_write_action", "ask"],
    ["meta-ads", "ads_create_campaign", "ask"],
    ["datadog", "create_datadog_monitor", "ask"],
    ["grafana", "update_dashboard", "ask"],
    ["planetscale", "execute_write_query", "ask"],
    ["buildkite", "cancel_build", "ask"],
    ["honeycomb-io", "create_board", "ask"],
    ["axiom-co", "createMonitor", "ask"],
    ["better-stack", "remove_monitor", "ask"],
    ["pylon-support", "send_issue_reply", "ask"],
    ["webflow", "any_tool", "ask"],
  ] as const)("%s %s is %s", (preset, name, expected) => {
    expect(decideToolPolicy({ ...tool, name }, { preset }, clean)).toBe(expected);
  });

  it("asks for a curated read when the server marks it destructive", () => {
    const destructive = { ...tool, name: "stripe_api_read", destructiveHint: true };
    expect(decideToolPolicy(destructive, { preset: "stripe" }, clean)).toBe("ask");
  });
});

it("limits a client to its listed workspaces", () => {
  const google = { clientId: "id", clientSecret: "secret", workspaces: ["T0TEST"] };
  const asana = { clientId: "id", clientSecret: "secret" };
  expect(oauthClientsFor({ google, asana }, "T0TEST")).toEqual({ google, asana });
  expect(oauthClientsFor({ google, asana }, "T0OTHER")).toEqual({ asana });
  expect(presetNotSetUp("gmail", oauthClientsFor({ google }, "T0OTHER"))).toContain(
    "MCP_GOOGLE_CLIENT_ID",
  );
});
