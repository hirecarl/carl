import { D1LedgerRepository } from "@carl/billing";
import { memberId, microUsd, orgId, taskId, workspaceId } from "@carl/core";
import {
  D1SlackInstallations,
  importTokenKey,
  modelOptionValue,
  providerKeySavedNotice,
} from "@carl/slack";
import { seedActivePlan } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { applyD1Migrations, createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConnectionsApi } from "../src/connections-api.js";
import worker from "../src/index.js";
import { knowledgeAccount } from "../src/knowledge-schema.js";
import { WorkspaceKnowledge } from "../src/workspace-knowledge.js";
import { McpCrypto } from "../src/mcp/crypto.js";
import { ownAppPurpose } from "../src/mcp/oauth.js";
import { McpStore } from "../src/mcp/store.js";

const network = setupNetwork();
const tavilyUrl = "https://mcp.tavily.com/mcp/";
const installer = memberId.parse("U_INSTALLER");
const everyAdmin: readonly string[] = [installer, "U_OTHER_ADMIN", "U_GUEST"];
let slackAdmins = everyAdmin;
let slackTeam: string | undefined;
let archived: readonly string[] = [];
let joined: readonly string[] = [];
/** The public channels the calling member is in, or undefined when Slack refuses to say. */
let theirs: readonly string[] | undefined;
let zone = "Africa/Lagos";
const posted: { method: string; channel: string; text: string }[] = [];

beforeAll(async () => {
  if (env.DB && env.TEST_MIGRATIONS) await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  network.enable();
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

beforeEach(() => {
  posted.length = 0;
  archived = [];
  joined = [];
  theirs = [];
  zone = "Africa/Lagos";
  slackAdmins = everyAdmin;
  slackTeam = undefined;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const body = await request.formData();
      const field = (key: string) => z.string().safeParse(body.get(key)).data ?? "";
      posted.push({
        method: params.method,
        channel: field("channel"),
        text: field("text") || field("markdown_text"),
      });
      switch (params.method) {
        case "auth.test":
          return HttpResponse.json({ ok: true, user_id: "U_CARL", bot_id: "B_CARL" });
        case "users.info": {
          const id = field("user");
          if (id === "U_UNKNOWN") return HttpResponse.json({ ok: false, error: "user_not_found" });
          return HttpResponse.json({
            ok: true,
            user: {
              id,
              is_admin: slackAdmins.includes(id),
              is_restricted: id === "U_GUEST",
              tz: zone,
              team_id: id === "U_FOREIGN" ? "T_FOREIGN" : slackTeam,
            },
          });
        }
        case "conversations.list":
          return HttpResponse.json({
            ok: true,
            channels: [
              {
                id: "CPUBLIC",
                name: "general",
                is_channel: true,
                is_private: false,
                is_archived: false,
              },
            ],
          });
        case "users.list":
          return HttpResponse.json({
            ok: true,
            members: [{ id: installer, name: "ada", real_name: "Ada" }],
          });
        case "conversations.info":
          return HttpResponse.json({
            ok: true,
            channel: {
              id: field("channel"),
              is_channel: true,
              is_private: field("channel") === "CPRIVATE",
              is_archived: archived.includes(field("channel")),
              is_member: joined.includes(field("channel")),
            },
          });
        case "users.conversations":
          if (!theirs) return HttpResponse.json({ ok: false, error: "ratelimited" });
          return HttpResponse.json({
            ok: true,
            channels: theirs.map((id) => ({
              id,
              name: id.toLowerCase(),
              is_channel: true,
              is_private: false,
              is_archived: false,
            })),
          });
        case "conversations.open":
          return HttpResponse.json({ ok: true, channel: { id: "D_INSTALLER" } });
        default:
          return HttpResponse.json({ ok: true, ts: "1.0" });
      }
    }),
    http.get(tavilyUrl, () => new HttpResponse(null, { status: 405 })),
    http.post(tavilyUrl, async ({ request }) => {
      const { id, method, params } = z
        .object({
          id: z.union([z.string(), z.number()]).optional(),
          method: z.string(),
          params: z.object({ protocolVersion: z.string().optional() }).optional(),
        })
        .parse(await request.json());
      const reply = (result: object) => HttpResponse.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return reply({
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1.0" },
        });
      if (method === "tools/list")
        return reply({
          tools: [
            { name: "tavily_search", inputSchema: { type: "object" } },
            {
              name: "destructive_tool",
              inputSchema: { type: "object" },
              annotations: { destructiveHint: true },
            },
          ],
        });
      if (method === "notifications/initialized") return new HttpResponse(null, { status: 202 });
      return HttpResponse.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Unknown method" },
      });
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

async function install(name: string, knowledgeConsent = false, org = orgId.parse(`web-${name}`)) {
  const team = workspaceId.parse(`T_WEB_${name}`);
  if (!env.DB) throw new Error("Expected D1");
  await env.DB.prepare("INSERT INTO orgs (id, created_at) VALUES (?, 0) ON CONFLICT DO NOTHING")
    .bind(org)
    .run();
  const installations = new D1SlackInstallations(
    env.DB,
    await importTokenKey(env.SLACK_TOKEN_ENCRYPTION_KEY),
  );
  await installations.link(
    {
      teamId: team,
      orgId: org,
      botUserId: memberId.parse("U_CARL"),
      botToken: `xoxb-fixture-${name}`,
      installerUserId: installer,
      knowledgeConsent,
    },
    0,
  );
  return { team, org };
}

const api = () => new ConnectionsApi(createExecutionContext(), env);
const hosted = it.runIf(Boolean(env.DB));

it.runIf(!env.DB)("is off for self-hosted Carl, which has no web app", async () => {
  const caller = { workspaceId: "T_SELF", memberId: installer, orgId: "self" };
  await expect(api().list(caller)).resolves.toEqual({
    role: "ineligible",
    connections: [],
    notSetUp: [],
  });
});

hosted("serves only the workspace's own organization", async () => {
  const { team } = await install("other");
  const caller = { workspaceId: team, memberId: installer, orgId: "someone-else" };
  await expect(api().list(caller)).resolves.toEqual({
    role: "ineligible",
    connections: [],
    notSetUp: [],
  });
  await expect(
    api().run({ ...caller, action: { kind: "connect", target: "tavily", private: false } }),
  ).resolves.toEqual({ kind: "message", text: "Carl isn't installed in that Slack workspace." });
  await expect(
    api().list({ workspaceId: "T_WEB_MISSING", memberId: installer, orgId: "web-other" }),
  ).resolves.toEqual({ role: "ineligible", connections: [], notSetUp: [] });
});

hosted("keeps custom OAuth app credentials encrypted and scoped to the connection", async () => {
  const { team, org } = await install("oauth-app");
  const other = await install("oauth-other");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  const member = { ...caller, memberId: memberId.parse("U_WEB_MEMBER") };
  const foreign = { ...caller, orgId: other.org };
  const app = { clientId: "fixture-customer-id", clientSecret: "fixture-customer-secret" };
  const action = {
    kind: "connect-own-app" as const,
    target: "https://custom.example.test/mcp",
    private: false,
    app,
  };
  for (const denied of [member, foreign]) {
    await expect(api().run({ ...denied, action })).resolves.toMatchObject({ kind: "message" });
  }
  expect((await api().list(caller)).connections).toEqual([]);
  await expect(
    api().run({ ...caller, action: { ...action, target: tavilyUrl } }),
  ).resolves.toMatchObject({
    kind: "message",
  });
  const result = await api().run({ ...caller, action });
  expect(result.kind).toBe("redirect");
  const listed = await api().list(caller);
  expect(listed.ownAppRedirectUrl).toBe(`${env.CARL_AGENT_URL}/mcp/callback`);
  const id = z.string().parse(listed.connections[0]?.id);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const read = () =>
    runInDurableObject(workspace, (_agent, state) =>
      new McpStore(state.storage).credential(id, "oauth-app"),
    );
  const sealed = z.string().parse(await read());
  expect(sealed).not.toContain(app.clientSecret);
  const cipher = new McpCrypto(z.string().parse(env.MCP_TOKEN_ENCRYPTION_KEY));
  await expect(cipher.open(team, id, ownAppPurpose(org), sealed)).resolves.toBe(
    JSON.stringify(app),
  );
  await expect(cipher.open(team, id, ownAppPurpose(other.org), sealed)).rejects.toThrow();

  const detail = (viewer: typeof caller) => api().detail({ ...viewer, id });
  const saved = await detail(caller);
  expect(saved).toMatchObject({ connection: { ownAppSaved: true } });
  const memberDetail = await detail(member);
  expect(memberDetail).toMatchObject({ role: "member", connection: { id } });
  expect(memberDetail).not.toHaveProperty("connection.ownAppSaved");
  expect(await detail(foreign)).toEqual({ role: "ineligible" });
  const otherWorkspace = { ...caller, workspaceId: other.team, orgId: other.org };
  expect(await detail(otherWorkspace)).toEqual({ role: "admin" });
  await expect(cipher.open(other.team, id, ownAppPurpose(org), sealed)).rejects.toThrow();
  for (const kind of ["reconnect", "disconnect"] as const) {
    await expect(api().run({ ...otherWorkspace, action: { kind, id } })).resolves.toEqual({
      kind: "message",
      text: "I couldn't find that connection. Use `connections` to check the ID.",
    });
  }
  const otherApp = { clientId: "other-customer-id", clientSecret: "other-customer-secret" };
  await expect(
    api().run({ ...otherWorkspace, action: { ...action, app: otherApp } }),
  ).resolves.toMatchObject({ kind: "redirect" });
  expect(await read()).toBe(sealed);
  expect(await detail(caller)).toMatchObject({ connection: { id, ownAppSaved: true } });
  expect(await api().list(member)).not.toHaveProperty("ownAppRedirectUrl");
  const publicData = JSON.stringify([result, listed, saved, memberDetail]);
  expect(publicData).not.toContain(app.clientId);
  expect(publicData).not.toContain(app.clientSecret);
  await api().run({ ...caller, action: { kind: "disconnect", id } });
  expect(await read()).toBeUndefined();
});

hosted("audits a custom OAuth app replacement once without recording credentials", async () => {
  const { team, org } = await install("oauth-audit");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  const action = {
    kind: "connect-own-app" as const,
    target: "https://custom.example.test/mcp",
    private: false,
    app: { clientId: "original-id", clientSecret: "original-secret" },
  };
  await expect(api().run({ ...caller, action })).resolves.toMatchObject({ kind: "redirect" });
  const { connections } = await api().list(caller);
  const id = z.string().parse(connections[0]?.id);

  const replacement = { clientId: "replacement-id", clientSecret: "replacement-secret" };
  const actor = memberId.parse("U_OTHER_ADMIN");
  await expect(
    api().run({ ...caller, memberId: actor, action: { ...action, app: replacement } }),
  ).resolves.toMatchObject({ kind: "redirect" });

  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const entries = await runInDurableObject(workspace, (_agent, { storage }) =>
    storage.sql.exec("SELECT actor, detail, link FROM audit_events ORDER BY rowid").toArray(),
  );
  const connection = { id, preset: null };
  expect(entries).toEqual([
    {
      actor: installer,
      detail: JSON.stringify({ kind: "connection", action: "added", connection }),
      link: null,
    },
    {
      actor,
      detail: JSON.stringify({ kind: "connection", action: "changed", connection }),
      link: null,
    },
  ]);
});

hosted(
  "returns only the caller's Activity, even for admins, and checks Slack membership",
  async () => {
    const { team, org } = await install("activity");
    slackTeam = team;
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    const scope = { workspaceId: team, orgId: org };
    const member = memberId.parse("U_WEB_MEMBER");
    const other = memberId.parse("U_OTHER");
    const caller = { ...scope, memberId: member };
    const prompt = `${"Review the weekly report. ".repeat(5)}Private detail`;
    const created = await api().createSchedule({
      ...caller,
      task: { prompt, days: [1], time: "09:00", connectionId: null },
    });
    if (!created.created) throw new Error("Expected a schedule");
    const scheduleId = created.created;
    const seed = (id: string, owner = member, account = org) =>
      workspace.recordActivity({
        ...scope,
        orgId: account,
        memberId: owner,
        taskId: taskId.parse(id),
        at: Date.now(),
        event: "start",
        kind: "schedule",
        scheduleId,
        channelId: "D_PRIVATE",
      });
    await seed("own");
    await seed("other", other);
    await seed("admin", installer);
    await seed("foreign", member, orgId.parse("another-org"));
    const result = await api().activity(caller);
    expect(result).toMatchObject({
      role: "member",
      rows: [{ taskId: "own", prompt: `${prompt.slice(0, 119)}…` }],
    });
    for (const [memberId, role, taskId] of [
      [other, "member", "other"],
      [installer, "admin", "admin"],
    ] as const) {
      await expect(api().activity({ ...scope, memberId })).resolves.toMatchObject({
        role,
        rows: [{ taskId, prompt: undefined }],
      });
    }
    for (const memberId of ["U_GUEST", "U_FOREIGN"])
      await expect(api().activity({ ...scope, memberId })).resolves.toEqual({ role: "ineligible" });
    await expect(api().activity({ ...caller, orgId: "another-org" })).resolves.toEqual({
      role: "ineligible",
    });
    await api().changeSchedule({
      ...caller,
      action: { scheduleId, action: "delete" },
    });
    await expect(api().activity(caller)).resolves.toMatchObject({
      rows: [{ taskId: "own", prompt: undefined }],
    });
  },
);

async function startTavily(caller: Parameters<ConnectionsApi["list"]>[0], personal = false) {
  const started = await api().run({
    ...caller,
    action: { kind: "connect", target: "tavily", private: personal },
  });
  if (started.kind !== "redirect") throw new Error("Expected a setup link");
  const token = new URL(started.url).pathname.split("/").at(-1) ?? "";
  return worker.fetch(
    new Request(started.url, {
      method: "POST",
      headers: { origin: "null", "sec-fetch-site": "same-origin" },
      body: new URLSearchParams({ token, key: "fixture-tavily-key" }),
    }),
    env,
    createExecutionContext(),
  );
}

hosted("attributes dashboard charges and receipts to each workspace's reservations", async () => {
  const a = await install("activity-cost-a");
  const b = await install("activity-cost-b", false, a.org);
  if (!env.DB) throw new Error("Expected D1");
  await seedActivePlan(env.DB, a.org);
  await new D1LedgerRepository(env.DB).append(a.org, {
    kind: "topup",
    amount: microUsd(1_000_000),
    idempotencyKey: "dashboard-activity-credit",
    createdAt: Date.now(),
  });
  const dashboard = api();
  const task = taskId.parse("shared-task");
  const prepare = async ({ team, org }: typeof a, amount: number) => {
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    const caller = { workspaceId: team, orgId: org, memberId: installer };
    await workspace.recordActivity({
      ...caller,
      taskId: task,
      at: Date.now(),
      event: "start",
      kind: "schedule",
      scheduleId: null,
      channelId: "D_INSTALLER",
    });
    const hold = await workspace.reserve(
      {
        ...caller,
        taskId: task,
        kind: "model",
        maxCost: microUsd(100_000),
      },
      org,
    );
    if (hold.kind !== "reserved") throw new Error(`Expected a reservation, got ${hold.kind}`);
    await workspace.settle(hold.reservation.id, microUsd(amount));
    return { caller, workspace };
  };
  const left = await prepare(a, 10_000);
  const right = await prepare(b, 20_000);
  for (const [{ caller, workspace }, expected] of [
    [left, 11_000],
    [right, 22_000],
  ] as const) {
    await expect(dashboard.activity(caller)).resolves.toMatchObject({
      rows: [{ taskId: task, cost: expected }],
    });
    await expect(
      workspace.taskReceipt({ workspaceId: caller.workspaceId, taskId: task }),
    ).resolves.toMatchObject({ total: expected });
    await expect(dashboard.settings(caller)).resolves.toMatchObject({
      receipts: [{ taskId: task, total: expected }],
    });
  }

  await env.DB.exec("ALTER TABLE ledger_entries RENAME TO unavailable_ledger_entries");
  try {
    const result = await dashboard.activity(left.caller);
    expect(result).toMatchObject({ role: "admin", rows: [{ taskId: task, status: "running" }] });
    expect(result).not.toHaveProperty("rows.0.cost");
  } finally {
    await env.DB.exec("ALTER TABLE unavailable_ledger_entries RENAME TO ledger_entries");
  }
});

hosted(
  "connects from the web, DMs the summary and returns the browser to the web app",
  async () => {
    const { team, org } = await install("connect");
    const caller = { workspaceId: team, memberId: installer, orgId: org };
    await expect(api().list(caller)).resolves.toEqual({
      role: "admin",
      connections: [],
      // No vendor OAuth apps are set in tests, so the presets that need one can't connect.
      notSetUp: [
        "hubspot",
        "asana",
        "gmail",
        "google-calendar",
        "google-drive",
        "google-docs",
        "google-sheets",
        "google-slides",
        "bigquery",
      ],
      ownAppRedirectUrl: `${env.CARL_AGENT_URL}/mcp/callback`,
    });
    const done = await startTavily(caller);
    const { connections } = await api().list(caller);
    const id = connections[0]?.id ?? "";
    expect(connections[0]).toMatchObject({ name: "Tavily", status: "active" });
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe(
      `${env.CARL_WEB_URL}/app/connections?team=${team}&connected=${id}`,
    );
    expect(posted.find(({ text }) => text.includes("is connected"))?.channel).toBe("D_INSTALLER");
    expect(posted.some(({ channel }) => channel === "web")).toBe(false);
  },
);

hosted(
  "lets a member connect a personal preset from the web, but not a workspace one",
  async () => {
    const { team, org } = await install("member");
    const caller = { workspaceId: team, memberId: memberId.parse("U_WEB_MEMBER"), orgId: org };
    await expect(api().list(caller)).resolves.toMatchObject({ role: "member", connections: [] });
    const connect = (target: string) =>
      api().run({ ...caller, action: { kind: "connect", target, private: false } });
    await expect(connect("tavily")).resolves.toEqual({
      kind: "message",
      text: "Only a Slack workspace admin or owner can do that.",
    });
    // Past the admin check: only the missing Google OAuth app stops a member's own Gmail here.
    await expect(connect("gmail")).resolves.toMatchObject({
      kind: "message",
      text: expect.stringContaining("Gmail isn't set up on this deployment") as unknown,
    });
  },
);

hosted(
  "requires a full Slack member in the installed organization for dashboard RPCs",
  async () => {
    const { team, org } = await install("membership");
    const caller = { workspaceId: team, memberId: installer, orgId: org };
    const action = { kind: "instructions", text: "Private workspace guidance." } as const;
    await expect(api().changeSettings({ ...caller, action })).resolves.toEqual({
      notice: "Workspace instructions saved.",
    });
    for (const other of [
      { ...caller, orgId: "wrong-org" },
      ...["U_GUEST", "U_UNKNOWN", "U_FOREIGN"].map((memberId) => ({ ...caller, memberId })),
    ]) {
      await expect(api().settings(other)).resolves.toEqual({ role: "ineligible" });
      await expect(api().schedules(other)).resolves.toEqual({ role: "ineligible" });
      await expect(api().directory({ ...other, kind: "channels" })).resolves.toBeUndefined();
      await expect(api().list(other)).resolves.toMatchObject({
        role: "ineligible",
        connections: [],
      });
      await expect(api().detail({ ...other, id: "c_aaaaaaaa" })).resolves.toEqual({
        role: "ineligible",
      });
      await expect(
        api().run({ ...other, action: { kind: "connect", target: "tavily", private: false } }),
      ).resolves.toMatchObject({ kind: "message" });
      await expect(
        api().changeSchedule({ ...other, action: { scheduleId: "aaaaaa", action: "delete" } }),
      ).resolves.toEqual({
        notice: "Sign in with a full member account for this Slack workspace.",
      });
      await expect(
        api().changeSettings({ ...other, action: { ...action, text: "Forged change" } }),
      ).resolves.toEqual({
        notice: "Sign in with a full member account for this Slack workspace.",
      });
    }
    await expect(
      api().changeSettings({ ...caller, action: { ...action, text: "x".repeat(20_000) } }),
    ).resolves.toEqual({
      notice: "Check the value and try again.",
    });
    await expect(api().settings(caller)).resolves.toMatchObject({ instructions: action.text });
  },
);

hosted("saves the brand kit for admins and shows it to nobody else", async () => {
  const { team, org } = await install("brand");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  const other = { ...caller, memberId: memberId.parse("U_WEB_MEMBER") };
  const action = {
    kind: "brand-kit",
    text: { colors: "#112233", font: "Inter", tone: "Warm." },
  } as const;
  await expect(api().changeSettings({ ...other, action })).resolves.toEqual({
    notice: "Ask a Slack workspace admin to change this setting.",
  });
  await expect(
    api().changeSettings({ ...caller, action: { ...action, logo: new Uint8Array([1, 2]) } }),
  ).resolves.toEqual({ notice: "Upload the logo as a PNG or JPEG file." });
  await expect(api().changeSettings({ ...caller, action })).resolves.toEqual({
    notice: "Brand kit saved.",
  });
  await expect(api().settings(caller)).resolves.toMatchObject({
    brand: { colors: "#112233", font: "Inter", tone: "Warm." },
  });
  await expect(api().settings(other)).resolves.not.toHaveProperty("brand");
});

hosted("lets full members browse and forget learned facts in the installed org", async () => {
  const { team, org } = await install("learned", true);
  slackTeam = team;
  const caller = { workspaceId: team, orgId: org, memberId: "U_MEMBER" };
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const dashboard = api();
  const other = await install("learned-other", true, org);
  const otherCaller = { ...caller, workspaceId: other.team };
  const query = "Atla";
  await expect(dashboard.learnedFacts({ ...caller, query: "" })).resolves.toEqual({
    facts: [],
    more: false,
  });
  await workspace.learningChannels(team);
  const text = "Atlas ships Friday.";
  const channel = "CPUBLIC";
  const permalink = "https://team.slack.com/archives/CPUBLIC/p1000000";
  const observed_at = Date.now();
  const id = await runInDurableObject(workspace, (_instance, state) => {
    const { sql, account } = new WorkspaceKnowledge(state.storage).forAccount(
      knowledgeAccount(org),
    );
    sql.exec(
      "INSERT INTO knowledge_cursor (account, channel, state) VALUES (?, ?, 2)",
      account,
      channel,
    );
    const { id } = z.object({ id: z.number() }).parse(
      sql
        .exec(
          `INSERT INTO knowledge_fact (account, subject, predicate, text, normalized, valid_from, observed_at, confidence)
      VALUES (?, 1, 'release', ?, 'atlas ships friday', ?, ?, 1) RETURNING id`,
          account,
          text,
          observed_at,
          observed_at,
        )
        .one(),
    );
    sql.exec(
      "INSERT INTO knowledge_evidence VALUES (?, ?, ?, '1.000000', ?)",
      account,
      id,
      channel,
      permalink,
    );
    sql.exec(
      "INSERT INTO knowledge_fts (rowid, text, account) VALUES (?, ?, ?)",
      id,
      text,
      account,
    );
    return id;
  });
  slackTeam = other.team;
  for (const search of ["", query]) {
    await expect(dashboard.learnedFacts({ ...otherCaller, query: search })).resolves.toEqual({
      facts: [],
      more: false,
    });
  }
  await expect(dashboard.forgetLearnedFact({ ...otherCaller, id })).resolves.toEqual({
    notice: "That fact is no longer available.",
  });
  slackTeam = team;
  for (const other of [
    { ...caller, orgId: "wrong-org" },
    ...["U_GUEST", "U_UNKNOWN", "U_FOREIGN"].map((memberId) => ({ ...caller, memberId })),
  ]) {
    await expect(dashboard.learnedFacts({ ...other, query })).resolves.toBeUndefined();
    await expect(dashboard.forgetLearnedFact({ ...other, id })).resolves.toEqual({
      notice: "Sign in with a full member account for this Slack workspace.",
    });
  }
  const disabledEnv = { ...env, CARL_CHANNEL_LEARNING: "false" };
  const off = new ConnectionsApi(createExecutionContext(), disabledEnv);
  await expect(off.learnedFacts({ ...caller, query })).resolves.toBeUndefined();
  await expect(off.forgetLearnedFact({ ...caller, id })).resolves.toEqual({
    notice: "Channel learning is off for this workspace.",
  });

  await expect(dashboard.learnedFacts({ ...caller, query })).resolves.toEqual({
    facts: [{ id, text, channel, permalink, observed_at }],
    more: false,
  });
  await expect(dashboard.forgetLearnedFact({ ...caller, id })).resolves.toEqual({
    notice: "Fact forgotten.",
  });
  await expect(dashboard.learnedFacts({ ...caller, query })).resolves.toEqual({
    facts: [],
    more: false,
  });
  await expect(dashboard.forgetLearnedFact({ ...caller, id })).resolves.toEqual({
    notice: "That fact is no longer available.",
  });
});

hosted(
  "manages skills from the dashboard, for the caller's own workspace and role only",
  async () => {
    const { team, org } = await install("skills");
    const other = await install("skills-other");
    slackTeam = team;
    const admin = { workspaceId: team, orgId: org, memberId: installer };
    const member = { ...admin, memberId: "U_MEMBER" };
    const skill = { name: "notes", description: "Notes", instructions: "Steps", files: {} };
    const save = (scope: "workspace" | "personal") => ({ kind: "save" as const, scope, skill });
    await api().changeSkill({ ...member, change: save("personal") });
    await api().changeSkill({ ...member, change: save("workspace") });

    const own = { scope: "personal", name: "notes" } as const;
    await expect(api().skill({ ...member, target: own })).resolves.toMatchObject({
      role: "member",
      skill: { instructions: "Steps", updatedBy: "U_MEMBER" },
    });
    const seen = await api().skills(admin);
    expect(seen).toMatchObject({ role: "admin", workspace: [], personal: [] });
    if (seen.role === "ineligible") throw new Error("Expected the admin's skills");
    const [proposal] = seen.proposals;
    if (!proposal) throw new Error("Expected the member's proposal");
    expect(proposal).toMatchObject({ name: "notes", proposedBy: "U_MEMBER", outside: false });
    // An admin can't read a member's personal skill.
    await expect(api().skill({ ...admin, target: own })).resolves.toEqual({
      role: "admin",
      skill: undefined,
    });

    const approve = { kind: "approve", id: proposal.id } as const;
    await expect(api().changeSkill({ ...member, change: approve })).resolves.toMatchObject({
      notice: expect.stringContaining("has to approve") as string,
    });
    await api().changeSkill({ ...admin, change: approve });
    await expect(api().skills(member)).resolves.toMatchObject({
      role: "member",
      workspace: [{ name: "notes" }],
      personal: [{ name: "notes" }],
      proposals: [],
    });

    for (const outsider of [
      { ...admin, memberId: "U_GUEST" },
      { ...admin, orgId: other.org },
      { ...admin, workspaceId: other.team },
    ]) {
      await expect(api().skills(outsider)).resolves.toEqual({ role: "ineligible" });
      await expect(
        api().skill({ ...outsider, target: { scope: "workspace", name: "notes" } }),
      ).resolves.toEqual({ role: "ineligible" });
      await api().changeSkill({
        ...outsider,
        change: { kind: "delete", scope: "workspace", name: "notes" },
      });
    }
    await expect(api().skills(member)).resolves.toMatchObject({ workspace: [{ name: "notes" }] });
    slackTeam = undefined;
    await expect(
      api().skills({ ...admin, workspaceId: other.team, orgId: other.org }),
    ).resolves.toMatchObject({ workspace: [], personal: [], proposals: [] });
  },
);

hosted("hides learned facts and refuses Forget without install consent", async () => {
  const { team, org } = await install("learning-not-allowed");
  slackTeam = team;
  const caller = { workspaceId: team, orgId: org, memberId: "U_MEMBER" };
  await expect(api().learnedFacts({ ...caller, query: "" })).resolves.toBeUndefined();
  await expect(api().forgetLearnedFact({ ...caller, id: 1 })).resolves.toEqual({
    notice: "Channel learning is off for this workspace.",
  });
});

hosted(
  "denies each admin setting to members and keeps admin data out of their responses",
  async () => {
    const { team, org } = await install("settings", true);
    const caller = { workspaceId: team, memberId: installer, orgId: org };
    const member = memberId.parse("U_MEMBER");
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    const channelId = "CFACTS";
    const fact = await workspace.changeChannelMemory(
      { workspaceId: team, orgId: org, channelId },
      { kind: "save", eventId: "Ev_web_fact", text: "Release on Friday." },
      { memberId: member, messageTs: "1.000001" },
    );
    if (fact.kind !== "saved") throw new Error("Expected a saved fact");
    await api().changeSettings({ ...caller, action: { kind: "default-limit", amount: "25" } });
    await expect(
      api().changeSettings({
        ...caller,
        action: { kind: "learning", channels: ["CPRIVATE"] },
      }),
    ).resolves.toEqual({
      notice: "Choose public channels that aren't shared with another company.",
    });
    await expect(
      api().changeSettings({
        ...caller,
        action: { kind: "learning", channels: ["CPUBLIC"] },
      }),
    ).resolves.toEqual({ notice: "Learning channels saved." });
    // A saved channel that was archived later doesn't block the next save.
    archived = ["CPUBLIC"];
    await expect(
      api().changeSettings({
        ...caller,
        action: { kind: "learning", channels: ["CPUBLIC"] },
      }),
    ).resolves.toEqual({ notice: "Learning channels saved." });
    const asMember = { ...caller, memberId: member };
    const channels = { names: [{ id: "CPUBLIC", name: "general" }], partial: false };
    await expect(api().directory({ ...caller, kind: "channels" })).resolves.toEqual(channels);
    await expect(api().directory({ ...asMember, kind: "channels" })).resolves.toEqual(channels);
    expect(posted.filter(({ method }) => method === "conversations.list")).toHaveLength(1);
    await expect(api().directory({ ...caller, kind: "members" })).resolves.toEqual({
      names: [{ id: installer, name: "Ada", detail: "@ada" }],
      partial: false,
    });
    await expect(api().directory({ ...asMember, kind: "members" })).resolves.toBeUndefined();
    const before = await api().settings(caller);
    expect(before).toMatchObject({ learningChannels: ["CPUBLIC"] });
    if (before.role !== "admin") throw new Error("Expected admin settings");
    const options = "options" in before.model ? before.model.options : [];
    const chosen = options[0] ?? before.model.current;
    const forged = { ...caller, memberId: member, isAdmin: true, setBy: installer };
    const attempts = [
      { kind: "instructions", text: "Forged instructions." },
      { kind: "model", value: `${chosen.provider}:${chosen.id}` },
      { kind: "mode", mode: "own" },
      { kind: "save-key", provider: "openai", key: "sk-fixture-member-key-forge" },
      { kind: "remove-key", provider: "openai" },
      { kind: "delete-fact", channelId, id: fact.id },
      { kind: "learning", channels: ["CTEST"] },
      { kind: "default-limit", amount: "none" },
      { kind: "member-limit", member, amount: "1" },
    ] satisfies Parameters<ConnectionsApi["changeSettings"]>[0]["action"][];
    for (const action of attempts) {
      await expect(api().changeSettings({ ...forged, action })).resolves.toEqual({
        notice: "Ask a Slack workspace admin to change this setting.",
      });
    }
    expect(await api().settings(caller)).toEqual(before);
    const view = await api().settings(forged);
    expect(view).toMatchObject({
      role: "member",
      memory: { facts: [{ id: fact.id, channelId, text: "Release on Friday." }] },
      spend: { member: { limit: 25_000_000 } },
    });
    expect(view).not.toHaveProperty("model.options");
    expect(view).not.toHaveProperty("modelKeys");
    expect(view).not.toHaveProperty("learningChannels");
    expect(view).not.toHaveProperty("spend.workspace");

    await expect(
      api().changeSettings({
        ...caller,
        action: { kind: "model", value: `${chosen.provider}:${chosen.id}` },
      }),
    ).resolves.toEqual({ notice: "Default model saved." });
    await api().changeSettings({
      ...caller,
      action: { kind: "member-limit", member, amount: "12.50" },
    });
    await api().changeSettings({
      ...caller,
      action: { kind: "delete-fact", channelId, id: fact.id },
    });
    await expect(
      workspace.homeState({ workspaceId: team, memberId: member }),
    ).resolves.toMatchObject({
      spend: { member: { limit: 12_500_000 } },
      memory: { total: 0, facts: [] },
    });
  },
);

hosted("checks provider keys, keeps them secret, and requires a key in own-key mode", async () => {
  const { team, org } = await install("keys");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  const key = "sk-fixture-dashboard-secret-never-echo";
  const save = () =>
    api().changeSettings({ ...caller, action: { kind: "save-key", provider: "openai", key } });
  const own = () => api().changeSettings({ ...caller, action: { kind: "mode", mode: "own" } });
  const remove = () =>
    api().changeSettings({ ...caller, action: { kind: "remove-key", provider: "openai" } });
  await expect(own()).resolves.toEqual({
    notice: "Save a provider key before switching to your own key.",
  });

  const checked = vi.fn<() => void>();
  let status = 401;
  network.use(
    http.get("https://api.openai.com/v1/models", ({ request }) => {
      expect(request.headers.get("Authorization")).toBe(`Bearer ${key}`);
      checked();
      return new HttpResponse(key, { status });
    }),
  );
  const log = vi.spyOn(console, "log");
  try {
    const rejected = await save();
    expect(rejected.notice).toContain("That key didn't work.");
    expect(rejected).not.toHaveProperty("keySaved");
    expect(JSON.stringify(rejected)).not.toContain(key);
    status = 200;
    const saved = await save();
    expect(saved).toEqual({ notice: providerKeySavedNotice, keySaved: true });
    expect(checked).toHaveBeenCalledTimes(2);
    await expect(own()).resolves.toEqual({ notice: "AI mode saved." });
    await expect(remove()).resolves.toEqual({
      notice: "Switch to Carl credits or save another key before removing the last key.",
    });
    const state = await api().settings(caller);
    expect(state).toMatchObject({
      aiMode: { mode: "own" },
    });
    expect("modelKeys" in state ? state.modelKeys?.providers : []).toContainEqual({
      provider: "openai",
      status: "stored",
    });
    expect(JSON.stringify(state)).not.toContain(key);
    expect(JSON.stringify(log.mock.calls)).not.toContain(key);
    await api().changeSettings({ ...caller, action: { kind: "mode", mode: "credits" } });
    await expect(remove()).resolves.toEqual({ notice: "Provider key removed." });
    await save();
    const [modeChanged, keyRemoved] = await Promise.all([own(), remove()]);
    expect(modeChanged.notice === "AI mode saved.").not.toBe(
      keyRemoved.notice === "Provider key removed.",
    );
  } finally {
    log.mockRestore();
  }
});

hosted("keeps dashboard settings and OpenRouter keys local to each workspace", async () => {
  const a = await install("settings-a", true);
  const b = await install("settings-b", true, a.org);
  const scope = { workspaceId: a.team, orgId: a.org, memberId: installer };
  const other = { ...scope, workspaceId: b.team };
  const dashboard = api();
  const change = (
    caller: typeof scope,
    action: Parameters<ConnectionsApi["changeSettings"]>[0]["action"],
  ) => dashboard.changeSettings({ ...caller, action });
  const key = "sk-or-v1-fixture-settings-scope";
  network.use(http.get("https://openrouter.ai/api/v1/key", () => new HttpResponse(null)));
  await expect(change(scope, { kind: "save-key", provider: "openrouter", key })).resolves.toEqual({
    notice: providerKeySavedNotice,
    keySaved: true,
  });
  await expect(change(scope, { kind: "mode", mode: "own" })).resolves.toEqual({
    notice: "AI mode saved.",
  });
  const aSettings = await dashboard.settings(scope);
  const model =
    aSettings.role === "admin" && "options" in aSettings.model
      ? aSettings.model.options[0]
      : undefined;
  if (!model) throw new Error("Expected an own-key model");
  await expect(change(scope, { kind: "model", value: modelOptionValue(model) })).resolves.toEqual({
    notice: "Default model saved.",
  });
  await change(scope, { kind: "instructions", text: "Workspace A guidance." });
  await change(scope, { kind: "default-limit", amount: "25" });
  await change(scope, { kind: "member-limit", member: installer, amount: "10" });
  await change(scope, { kind: "learning", channels: ["CPUBLIC"] });
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, a.team);
  const memory = await workspace.changeChannelMemory(
    { workspaceId: a.team, orgId: a.org, channelId: "CPUBLIC" },
    { kind: "save", eventId: "Ev_memory_scope", text: "Workspace A saved fact." },
    { memberId: installer, messageTs: "1.000001" },
  );
  if (memory.kind !== "saved") throw new Error("Expected a saved fact");
  const original = await dashboard.settings(scope);
  expect(original).toMatchObject({
    instructions: "Workspace A guidance.",
    model: { current: { provider: model.provider, id: model.id } },
    memory: { facts: [{ id: memory.id }] },
    aiMode: { mode: "own" },
    learningChannels: ["CPUBLIC"],
    spend: {
      member: { limit: 10_000_000 },
      workspace: { defaultLimit: { effective: 25_000_000 } },
    },
  });
  expect("modelKeys" in original ? original.modelKeys?.providers : []).toContainEqual({
    provider: "openrouter",
    status: "stored",
  });

  const bSettings = await dashboard.settings(other);
  expect(bSettings).toMatchObject({
    instructions: undefined,
    memory: { facts: [] },
    aiMode: { mode: "credits" },
    learningChannels: [],
  });
  expect("modelKeys" in bSettings ? bSettings.modelKeys?.providers : []).toContainEqual({
    provider: "openrouter",
    status: "unset",
  });
  const bModel =
    bSettings.role === "admin" && "options" in bSettings.model
      ? bSettings.model.options[0]
      : undefined;
  if (!bModel) throw new Error("Expected a credits model");
  await expect(change(other, { kind: "model", value: modelOptionValue(bModel) })).resolves.toEqual({
    notice: "Default model saved.",
  });
  await change(other, { kind: "instructions", text: "Workspace B guidance." });
  await change(other, { kind: "default-limit", amount: "5" });
  await change(other, { kind: "member-limit", member: installer, amount: "1" });
  await change(other, { kind: "learning", channels: [] });
  await change(other, { kind: "remove-key", provider: "openrouter" });
  await expect(
    change(other, { kind: "delete-fact", channelId: "CPUBLIC", id: memory.id }),
  ).resolves.toEqual({ notice: "That fact is no longer saved." });
  await expect(dashboard.settings(scope)).resolves.toEqual(original);
});

hosted(
  "uses each workspace's Slack token and directory cache even within one organization",
  async () => {
    const a = await install("directory-a");
    const b = await install("directory-b", false, a.org);
    network.use(
      http.post("https://slack.com/api/conversations.list", ({ request }) => {
        const suffix = request.headers.get("Authorization")?.split("-").at(-1);
        return HttpResponse.json({
          ok: true,
          channels: [
            {
              id: "CSHARED",
              name: `channel-${suffix ?? "missing"}`,
              is_channel: true,
              is_private: false,
              is_archived: false,
            },
          ],
        });
      }),
      http.post("https://slack.com/api/users.list", ({ request }) => {
        const suffix = request.headers.get("Authorization")?.split("-").at(-1);
        return HttpResponse.json({
          ok: true,
          members: [{ id: installer, name: "member", real_name: `Member ${suffix ?? "missing"}` }],
        });
      }),
    );
    const dashboard = api();
    for (const [{ team, org }, suffix] of [
      [a, "a"],
      [b, "b"],
    ] as const) {
      const caller = { workspaceId: team, orgId: org, memberId: installer };
      await expect(dashboard.directory({ ...caller, kind: "channels" })).resolves.toMatchObject({
        names: [{ id: "CSHARED", name: `channel-${suffix}` }],
      });
      await expect(dashboard.directory({ ...caller, kind: "members" })).resolves.toMatchObject({
        names: [{ id: installer, name: `Member ${suffix}` }],
      });
    }
  },
);

hosted(
  "keeps private schedule details scoped and refuses forged changes to another member's schedule",
  async () => {
    const { team, org } = await install("schedules");
    const member = memberId.parse("U_WEB_MEMBER");
    const scope = { workspaceId: team, orgId: org };
    const owner = { ...scope, memberId: member, channelId: "D_PRIVATE", threadTs: "1.000001" };
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    const prompt = `${"Review the weekly report. ".repeat(6)}Private prompt details.`;
    await workspace.saveScheduleDraft(owner, {
      prompt,
      rule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
      tz: "Europe/London",
      threadTs: owner.threadTs,
      connectionId: null,
    });
    const saved = await workspace.confirmScheduleDraft(owner);
    if (saved.kind !== "saved") throw new Error("Expected a schedule");
    const scheduleId = saved.schedule.id;
    const permalink = "https://slack.example.test/private-run";
    await workspace.recordScheduleTest({
      ...scope,
      scheduleId,
      occurrence: Date.now(),
      outcome: "done",
      cost: 42,
      permalink,
    });
    await expect(api().schedules(owner)).resolves.toMatchObject({
      schedules: [{ id: scheduleId, prompt, tz: "Europe/London", runs: [{ cost: 42, permalink }] }],
    });
    const other = { ...scope, memberId: "U_OTHER", isAdmin: true };
    await expect(api().schedules(other)).resolves.toEqual({ role: "member", schedules: [] });
    await expect(
      api().changeSchedule({ ...other, action: { scheduleId, action: "delete" } }),
    ).resolves.toEqual({
      notice: "Only the creator or a Slack workspace admin can change this schedule.",
    });
    const admin = { ...scope, memberId: installer };
    const result = await api().schedules(admin);
    expect(result).toMatchObject({
      role: "admin",
      schedules: [{ id: scheduleId, status: "active", runs: [{ permalink: null }] }],
    });
    expect(JSON.stringify(result)).not.toContain("Private prompt details.");
    expect(JSON.stringify(result)).not.toContain(owner.channelId);
    await expect(
      api().changeSchedule({ ...owner, action: { scheduleId, action: "pause" } }),
    ).resolves.toMatchObject({
      notice: "Schedule paused. Resume it before running it.",
    });
    await expect(
      api().changeSchedule({ ...admin, action: { scheduleId, action: "resume" } }),
    ).resolves.toEqual({ notice: "Schedule resumed." });
    await expect(
      api().changeSchedule({ ...admin, action: { scheduleId, action: "delete" } }),
    ).resolves.toEqual({ notice: "Schedule deleted." });
    await expect(api().schedules(owner)).resolves.toEqual({ role: "member", schedules: [] });
  },
);

hosted(
  "uses MCP policy rules and hides a private connection's tools from other admins",
  async () => {
    const { team, org } = await install("policies");
    const caller = { workspaceId: team, memberId: installer, orgId: org };
    await startTavily(caller, true);
    const { connections } = await api().list(caller);
    const id = connections[0]?.id;
    if (!id) throw new Error("Expected a connection");
    const tool = "tavily_search";
    const run = async (
      action: Parameters<ConnectionsApi["run"]>[0]["action"],
      memberId: string = installer,
    ) => {
      const result = await api().run({ ...caller, memberId, action });
      if (result.kind !== "message") throw new Error("Expected a management result");
      return result.text;
    };
    const tools = async (owner: Parameters<ConnectionsApi["detail"]>[0]) => {
      const result = await api().detail(owner);
      return "connection" in result ? result.connection.tools : [];
    };
    const otherAdmin = "U_OTHER_ADMIN";
    await expect(api().detail({ ...caller, memberId: otherAdmin, id })).resolves.toEqual({
      role: "admin",
    });
    await expect(run({ kind: "allow", id, tool }, otherAdmin)).resolves.toContain("couldn't find");
    expect(await tools({ ...caller, id })).toContainEqual({ name: tool, policy: "auto" });
    await expect(run({ kind: "allow", id, tool: "destructive_tool" })).resolves.toContain(
      "refuses tools marked destructive",
    );
    await run({ kind: "deny", id, tool });
    expect(await tools({ ...caller, id })).toContainEqual({ name: tool, policy: "off" });
    await run({ kind: "disable", id });
    await expect(api().detail({ ...caller, id })).resolves.toMatchObject({
      connection: { status: "disabled" },
    });

    const shared = await install("policies-shared");
    const sharedCaller = { workspaceId: shared.team, memberId: installer, orgId: shared.org };
    await startTavily(sharedCaller);
    const sharedId = (await api().list(sharedCaller)).connections[0]?.id;
    if (!sharedId) throw new Error("Expected a workspace connection");
    const member = { ...sharedCaller, memberId: "U_WEB_MEMBER" };
    for (const action of [
      { kind: "allow", id: sharedId, tool },
      { kind: "deny", id: sharedId, tool },
      ...(["disable", "enable", "disconnect", "reconnect"] as const).map((kind) => ({
        kind,
        id: sharedId,
      })),
    ] satisfies Parameters<ConnectionsApi["run"]>[0]["action"][]) {
      await expect(api().run({ ...member, action })).resolves.toMatchObject({
        text: "Only a Slack workspace admin or owner can do that.",
      });
    }
    await expect(api().detail({ ...member, id: sharedId })).resolves.toMatchObject({
      connection: { status: "active" },
    });
    expect(await tools({ ...member, id: sharedId })).toContainEqual({ name: tool, policy: "auto" });
  },
);

hosted("treats whoever installed Carl as an admin, as App Home does", async () => {
  slackAdmins = [];
  const { team, org } = await install("installer-admin");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  const action = { kind: "instructions", text: "Saved by the installer." } as const;
  await expect(api().changeSettings({ ...caller, action })).resolves.toEqual({
    notice: "Workspace instructions saved.",
  });
  await expect(api().settings(caller)).resolves.toMatchObject({
    role: "admin",
    instructions: "Saved by the installer.",
  });
  // Schedule commands in Slack go by the Slack role alone, so the web does too.
  await expect(api().schedules(caller)).resolves.toMatchObject({ role: "member" });
});

hosted("sets up a task from the web for a member, and only where Carl can post it", async () => {
  const { team, org } = await install("new-task");
  const caller = { workspaceId: team, memberId: "U_WEB_MEMBER", orgId: org };
  const task = {
    prompt: "Write a standup message.",
    days: [5, 1],
    time: "09:00",
    connectionId: null,
  };
  const create = (extra: object = {}, as: object = {}) =>
    api().createSchedule({ ...caller, ...as, task: { ...task, ...extra } });

  theirs = ["CIN"];
  const defaults = await api().taskDefaults(caller);
  expect(defaults).toMatchObject({ role: "member", tz: "Africa/Lagos", memberChannels: ["CIN"] });
  theirs = undefined;
  await expect(api().taskDefaults(caller)).resolves.toMatchObject({ memberChannels: undefined });
  if (!("cost" in defaults)) throw new Error("Expected defaults");
  expect(defaults.cost).toBeGreaterThan(0);
  const opus = { provider: "anthropic", id: "claude-opus-5-5" };
  expect(defaults.models.map(({ spec }) => spec.id)).toEqual([
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
  ]);
  const adminDefaults = await api().taskDefaults({ ...caller, memberId: installer });
  if (!("models" in adminDefaults)) throw new Error("Expected admin defaults");
  expect(adminDefaults.models.find(({ spec }) => spec.id === opus.id)?.cost).toBeGreaterThan(0);

  const first = await create();
  if (!("created" in first)) throw new Error("Expected a task");
  await expect(create()).resolves.toEqual(first);
  await expect(api().schedules(caller)).resolves.toMatchObject({
    schedules: [
      {
        id: first.created,
        prompt: task.prompt,
        schedule: "Every Monday and Friday at 09:00",
        tz: "Africa/Lagos",
        status: "active",
        model: null,
      },
    ],
  });
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const lookup = { workspaceId: team, scheduleId: first.created };
  await expect(workspace.scheduleDestination(lookup)).resolves.toEqual({
    channelId: "D_INSTALLER",
    threadTs: null,
  });
  const selected = { model: "anthropic:claude-opus-5-5" };
  await expect(create({ ...selected, isAdmin: true }, { isAdmin: true })).resolves.toEqual({
    notice:
      "Ask a workspace admin to pin this model, use the workspace default (anthropic:claude-sonnet-5-5), or pick a cheaper model.",
  });
  for (const id of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5-6"])
    await expect(create({ model: `anthropic:${id}` })).resolves.toHaveProperty("created");

  const asAdmin = { memberId: installer };
  await expect(create({ model: "anthropic:claude-opus-5-6" }, asAdmin)).resolves.toHaveProperty(
    "notice",
    expect.stringContaining("isn't available"),
  );
  const withModel = await create(selected, asAdmin);
  expect(withModel).toHaveProperty("created");
  expect(withModel).not.toEqual(first);
  await expect(create(selected, asAdmin)).resolves.toEqual(withModel);
  const listed = await api().schedules({ ...caller, ...asAdmin });
  if (!("schedules" in listed)) throw new Error("Expected schedules");
  expect(listed.schedules.map(({ model }) => model)).toContainEqual(opus);
  const unavailable = await create({ model: "openai:gpt-6.1-sol" });
  if (!("notice" in unavailable)) throw new Error("Expected an unavailable model notice");
  expect(unavailable.notice).toContain("That model isn't available");

  const wrongChannel = { notice: "Choose a public channel that you and Carl are both in." };
  joined = ["CIN", "CPRIVATE", "COLD", "CNOTTHEIRS"];
  theirs = ["CIN", "COUT", "CPRIVATE", "COLD"];
  archived = ["COLD"];
  for (const channelId of ["COUT", "CPRIVATE", "COLD", "CNOTTHEIRS"])
    await expect(create({ channelId })).resolves.toEqual(wrongChannel);
  theirs = undefined;
  await expect(create({ channelId: "CIN" })).rejects.toThrow();
  theirs = ["CIN"];
  await expect(create({ channelId: "CIN" })).resolves.toHaveProperty("created");

  for (const bad of [
    { time: "25:00" },
    { days: [] },
    { prompt: " " },
    { prompt: "x".repeat(2_001) },
  ])
    await expect(create(bad)).resolves.toHaveProperty("notice");
  const refused = { notice: "Sign in with a full member account for this Slack workspace." };
  for (const memberId of ["U_GUEST", "U_FOREIGN"])
    await expect(create({}, { memberId })).resolves.toEqual(refused);
  await expect(create({}, { orgId: "someone-else" })).resolves.toEqual(refused);
  await expect(api().taskDefaults({ ...caller, memberId: "U_GUEST" })).resolves.toEqual({
    role: "ineligible",
  });
  network.use(
    http.post("https://slack.com/api/users.info", () =>
      HttpResponse.json({ ok: false, error: "internal_error" }),
    ),
  );
  await expect(create(selected, asAdmin)).resolves.toEqual({
    notice: "Couldn't check your Slack role, try again.",
  });
});

hosted(
  "keeps web-created schedules, run history and connection choices in the selected workspace",
  async () => {
    const a = await install("web-schedule-a");
    const b = await install("web-schedule-b", false, a.org);
    const dashboard = api();
    const caller = { workspaceId: a.team, orgId: a.org, memberId: installer };
    const other = { ...caller, workspaceId: b.team };
    await startTavily(caller);
    const connectionId = z.string().parse((await dashboard.list(caller)).connections[0]?.id);
    const reportsId = "c_reportss";
    const workspace = await getAgentByName(env.WORKSPACE_AGENT, a.team);
    await runInDurableObject(workspace, (_agent, state) => {
      new McpStore(state.storage).create({
        id: reportsId,
        workspace_id: a.team,
        org_id: a.org,
        name: "Reports",
        preset: null,
        url: "https://reports.example.test/mcp",
        auth: "none",
        visibility: "workspace",
        owner_member_id: installer,
        status: "active",
        sdk_server_id: reportsId,
        origin_channel: "C_TEST",
        origin_thread_ts: "1700000000.000001",
      });
    });
    const task = {
      prompt: "Search for open issues.",
      days: [1],
      time: "09:00",
      connectionIds: [connectionId, reportsId],
    };
    await expect(
      dashboard.createSchedule({
        ...caller,
        task: {
          ...task,
          connectionIds: [connectionId, reportsId, "c_aaaaaaaa", "c_bbbbbbbb", "c_cccccccc"],
        },
      }),
    ).resolves.toEqual({ notice: "A schedule can use up to 4 connections." });
    const created = await dashboard.createSchedule({ ...caller, task });
    if (!("created" in created)) throw new Error(created.notice);
    const scheduleId = created.created;
    await workspace.recordScheduleTest({
      workspaceId: a.team,
      scheduleId,
      occurrence: Date.now(),
      outcome: "done",
      cost: microUsd(1_000),
      permalink: "https://team.slack.com/archives/CPUBLIC/p1000000",
    });
    await expect(dashboard.createSchedule({ ...other, task })).resolves.toHaveProperty("notice");
    await expect(dashboard.schedules(other)).resolves.toEqual({ role: "admin", schedules: [] });
    for (const action of ["run", "pause", "resume", "delete"] as const) {
      await expect(
        dashboard.changeSchedule({ ...other, action: { scheduleId, action } }),
      ).resolves.toEqual({ notice: "Schedule not found." });
    }
    const listed = await dashboard.schedules(caller);
    expect(listed).toMatchObject({
      schedules: [
        {
          id: scheduleId,
          status: "active",
          runs: [{ trigger: "test", cost: 1_000 }],
        },
      ],
    });
    if (!("schedules" in listed)) throw new Error("Expected workspace schedules");
    expect(listed.schedules[0]?.connections.toSorted()).toEqual(["Reports", "Tavily"]);
  },
);

hosted("keeps a task on a private connection to its owner's direct messages", async () => {
  const { team, org } = await install("private-task");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  await startTavily(caller, true);
  const id = (await api().list(caller)).connections[0]?.id;
  if (!id) throw new Error("Expected a connection");
  joined = ["CIN"];
  const task = { prompt: "Find industry news.", days: [1], time: "09:00", connectionId: id };
  await expect(
    api().createSchedule({ ...caller, task: { ...task, channelId: "CIN" } }),
  ).resolves.toEqual({
    notice: "Tavily is connected only for you, so this task can only message you directly.",
  });
  await expect(
    api().createSchedule({ ...caller, memberId: "U_OTHER_ADMIN", task }),
  ).resolves.toHaveProperty("notice");
  const saved = await api().createSchedule({ ...caller, task });
  if (!("created" in saved)) throw new Error("Expected a task");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const [schedule] = await workspace.listWorkspaceSchedules({
    workspaceId: team,
    orgId: org,
    memberId: installer,
    isAdmin: false,
  });
  expect(schedule).toMatchObject({ connectionIds: [id], channelId: "D_INSTALLER" });
});

hosted(
  "adds a second task when the time zone or thread differs, and one for a double submit",
  async () => {
    const { team, org } = await install("same-task");
    const caller = { workspaceId: team, memberId: "U_WEB_MEMBER", orgId: org };
    const task = { prompt: "Write a standup.", days: [1], time: "09:00", connectionId: null };
    const create = async () => {
      const saved = await api().createSchedule({ ...caller, task });
      if (!("created" in saved)) throw new Error("Expected a task");
      return saved.created;
    };
    const [first, twice] = await Promise.all([create(), create()]);
    expect(twice).toBe(first);

    zone = "America/New_York";
    const moved = await create();
    expect(moved).not.toBe(first);
    await expect(create()).resolves.toBe(moved);

    const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
    await runInDurableObject(workspace, (_instance, { storage }) => {
      storage.sql.exec("UPDATE schedules SET thread_ts = '1.000001' WHERE id = ?", moved);
    });
    const unthreaded = await create();
    expect([first, moved]).not.toContain(unthreaded);
  },
);

hosted("uses no connection when the member picked none, whatever the prompt names", async () => {
  const { team, org } = await install("no-connection");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  await startTavily(caller, true);
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const prompt = "Use Tavily to find industry news.";
  // The same words asked in Slack do pick the connection.
  await expect(
    workspace.mcpScheduleRoute({ actor: { memberId: installer, orgId: org }, text: prompt }),
  ).resolves.toMatchObject({ kind: "connections", connections: [{ name: "Tavily" }] });
  const task = { prompt, days: [1], time: "09:00", connectionId: null };
  await expect(api().createSchedule({ ...caller, task })).resolves.toHaveProperty("created");
  const schedules = await workspace.listWorkspaceSchedules({
    workspaceId: team,
    orgId: org,
    memberId: installer,
    isAdmin: false,
  });
  expect(schedules).toMatchObject([{ prompt, connectionIds: [] }]);
});

hosted("limits the audit log to admins and the selected workspace", async () => {
  const a = await install("audit-a");
  const b = await install("audit-b");
  const caller = { workspaceId: a.team, orgId: a.org, memberId: installer };
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, a.team);
  const other = await getAgentByName(env.WORKSPACE_AGENT, b.team);
  const read = { ...caller, filter: "all" } as const;
  slackAdmins = ["U_OTHER_ADMIN"];

  await workspace.setWorkspaceInstructions({
    workspaceId: a.team,
    setBy: installer,
    text: "Private instructions for workspace A",
  });
  await other.setDefaultMemberLimit({
    workspaceId: b.team,
    setBy: installer,
    setting: { kind: "none" },
  });
  await workspace.setMemberLimit({
    workspaceId: a.team,
    setBy: installer,
    memberId: memberId.parse("U_MEMBER"),
    limit: 200_000,
  });
  await expect(
    workspace.dashboardAudit({ ...read, memberId: "U_MEMBER" }),
  ).resolves.toBeUndefined();
  await expect(api().audit({ ...read, memberId: "U_MEMBER" })).resolves.toEqual({ role: "member" });
  await expect(api().audit({ ...read, memberId: "U_GUEST" })).resolves.toEqual({
    role: "ineligible",
  });
  await expect(api().audit({ ...read, orgId: b.org })).resolves.toEqual({ role: "ineligible" });
  await expect(api().audit({ ...read, workspaceId: b.team, orgId: b.org })).resolves.toMatchObject({
    role: "admin",
    rows: [{ detail: { kind: "default_limit", setting: { kind: "none" } } }],
  });

  const result = await api().audit({ ...read, memberId: "U_OTHER_ADMIN", filter: "settings" });
  expect(result).toMatchObject({
    role: "admin",
    rows: [
      { actor: installer, detail: { kind: "member_limit", limit: 200_000 } },
      { actor: installer, detail: { kind: "instructions", cleared: false } },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("Private instructions");
  await expect(api().audit({ ...read, filter: "approvals" })).resolves.toEqual({
    role: "admin",
    rows: [],
  });

  const now = Date.now();
  const db = env.DB;
  if (!db) throw new Error("Expected D1");
  const entry = db.prepare(`INSERT INTO ledger_entries
    (id, org_id, kind, amount_micro_usd, spend_kind, member_id, task_id, idempotency_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  await db.batch([
    entry.bind("topup", a.org, "topup", 123_000, null, null, null, "topup:a", now + 10),
    entry.bind("here", a.org, "settle", 123_000, "model", installer, "task", "settle:here", now),
    entry.bind("tool", a.org, "settle", 20_000, "tool", installer, "task", "settle:tool", now + 1),
    entry.bind("free", a.org, "settle", 0, "model", installer, "free", "settle:free", now + 2),
    entry.bind(
      "other-member",
      a.org,
      "settle",
      123_000,
      "tool",
      "U_OTHER_ADMIN",
      "task",
      "settle:member",
      now - 1,
    ),
    entry.bind(
      "legacy",
      a.org,
      "settle",
      10_000,
      "tool",
      installer,
      null,
      "settle:legacy",
      now - 2,
    ),
    entry.bind(
      "other-workspace",
      a.org,
      "settle",
      123_000,
      "tool",
      installer,
      "task",
      "settle:elsewhere",
      now,
    ),
    entry.bind(
      "old-org",
      b.org,
      "settle",
      123_000,
      "tool",
      installer,
      "task",
      "settle:previous",
      now,
    ),
  ]);
  await runInDurableObject(workspace, (_agent, { storage }) => {
    for (const name of ["here", "tool", "free", "member", "legacy", "previous"]) {
      const key = `settle:${name}`;
      const actor = name === "member" ? "U_OTHER_ADMIN" : installer;
      const amount = name === "free" ? 0 : 123_000;
      storage.sql.exec(
        `INSERT INTO ledger_entries
        (idempotency_key, kind, amount_micro_usd, reservation_id, member_id, task_id,
          spend_kind, price_table_version, created_at)
        VALUES (?, 'settle', ?, ?, ?, 'task', 'model', 'fixture', ?)`,
        key,
        amount,
        key,
        actor,
        now + 2,
      );
    }
  });
  await expect(api().audit({ ...read, filter: "spend" })).resolves.toMatchObject({
    role: "admin",
    rows: [
      { actor: null, detail: { kind: "topup", amount: 123_000 } },
      {
        at: now + 1,
        actor: installer,
        detail: { kind: "settled", amount: 143_000, spendKind: null },
      },
      { actor: "U_OTHER_ADMIN", detail: { kind: "settled", amount: 123_000, spendKind: null } },
      { actor: installer, detail: { kind: "settled", amount: 10_000, spendKind: "tool" } },
    ],
  });
});

it.runIf(!env.DB)("groups self-hosted spend and keeps older audit events visible", async () => {
  const team = workspaceId.parse("T_SELF_AUDIT_SPEND");
  const caller = { workspaceId: team, memberId: installer };
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const now = Date.now();
  await workspace.recordApprovalAudit({
    workspaceId: team,
    id: "1234567890abcdef1234567890abcdef",
    at: now - 7 * 86_400_000,
    actor: installer,
    detail: { kind: "approval", decision: "approve", tool: null, channelId: "C_AUDIT" },
    link: null,
  });
  await workspace.setWorkspaceInstructions({ workspaceId: team, setBy: installer, text: "Saved" });
  await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(
      `WITH RECURSIVE calls(i) AS (VALUES (0) UNION ALL SELECT i + 1 FROM calls WHERE i < 1004)
      INSERT INTO ledger_entries
        (idempotency_key, kind, amount_micro_usd, reservation_id, member_id, task_id,
          spend_kind, price_table_version, created_at)
      SELECT 'settle:' || i, 'settle', CASE WHEN i = 1004 THEN 0 ELSE 10000 END,
        'call:' || i, ?, 'task:' || CASE WHEN i = 0 THEN 1003 ELSE i END,
        'model', 'fixture', ? + i FROM calls`,
      installer,
      now + 60_000,
    );
  });

  const all = await workspace.dashboardAudit({ ...caller, filter: "all" });
  expect(all).toHaveLength(202);
  expect(all?.slice(-2).map(({ detail }) => detail.kind)).toEqual(["instructions", "approval"]);
  const spend = await workspace.dashboardAudit({ ...caller, filter: "spend" });
  expect(spend).toHaveLength(1_000);
  expect(spend?.[0]).toMatchObject({
    at: now + 61_003,
    actor: installer,
    detail: { kind: "settled", amount: 20_000, spendKind: null },
  });
});

hosted("saves settings and spend limits when the audit insert fails", async () => {
  const { team, org } = await install("audit-write-failure");
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  await runInDurableObject(workspace, (_agent, { storage }) => {
    storage.sql.exec(`CREATE TRIGGER audit_write_fails BEFORE INSERT ON audit_events
      BEGIN SELECT RAISE(FAIL, 'Private database error'); END`);
  });
  const change = { workspaceId: team, setBy: installer };
  await workspace.setWorkspaceInstructions({ ...change, text: "Saved instructions" });
  await workspace.setDefaultMemberLimit({ ...change, setting: { kind: "limit", amount: 200_000 } });
  await expect(workspace.workspaceInstructions(team)).resolves.toBe("Saved instructions");
  await expect(
    workspace.usageSummary({ workspaceId: team, memberId: installer, includeWorkspace: true }),
  ).resolves.toMatchObject({ workspace: { defaultLimit: { effective: 200_000 } } });
  await expect(
    workspace.dashboardAudit({
      workspaceId: team,
      orgId: org,
      memberId: installer,
      filter: "settings",
    }),
  ).resolves.toEqual([]);
});

hosted("shows and changes a connection's level, and refuses a member left out", async () => {
  const { team, org } = await install("access-level");
  const caller = { workspaceId: team, memberId: installer, orgId: org };
  const member = { ...caller, memberId: memberId.parse("U_WEB_MEMBER") };
  expect((await startTavily(caller)).status).toBe(302);
  const [connection] = (await api().list(caller)).connections;
  const id = connection?.id ?? "";

  await expect(
    api().run({ ...member, action: { kind: "members", id, level: "read" } }),
  ).resolves.toMatchObject({
    text: expect.stringContaining("Only the connection's owner") as string,
  });
  await api().run({ ...caller, action: { kind: "members", id, level: "read" } });
  await expect(api().detail({ ...caller, id })).resolves.toMatchObject({
    connection: { readOnly: true, setsLevel: true },
  });
  await expect(api().detail({ ...member, id })).resolves.toMatchObject({
    connection: { readOnly: true },
  });

  await expect(
    api().changeSettings({
      ...caller,
      action: { kind: "member-access", mode: "chosen", members: [] },
    }),
  ).resolves.toEqual({ notice: "Saved who can use Carl." });
  await expect(api().settings(caller)).resolves.toMatchObject({ chosenMembers: [] });
  await expect(api().list(member)).resolves.toMatchObject({ role: "ineligible" });
  await expect(api().detail({ ...member, id })).resolves.toEqual({ role: "ineligible" });
  await expect(api().settings(member)).resolves.toEqual({ role: "ineligible" });
});
