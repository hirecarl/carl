import {
  connectionId,
  encodeBase64Url,
  inboundMessage,
  mcpPresets,
  memberId,
  taskId,
  workspaceId,
} from "@carl/core";
import type { MemberId } from "@carl/core";
import { FakeLanguageModel } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import { simulateReadableStream } from "ai";
import type { JSONSchema7 } from "ai";
import { createExecutionContext, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/index.js";
import { threadAgentName } from "../src/job.js";
import { customConnectionName, parseMcpCommand } from "../src/mcp/commands.js";
import { McpCrypto } from "../src/mcp/crypto.js";
import { WorkspaceAudit } from "../src/workspace-audit.js";
import { McpStore } from "../src/mcp/store.js";
import { wireThread } from "../src/wiring/thread.js";
import type { WorkspaceAgent } from "../src/workspace-agent.js";
import { fileId, slackFileUpload } from "./fixtures/slack-file-upload.js";

const root = "https://carl.example.test";
/** The address hosted Carl's edge Worker forwards `root` to. */
const forwarded = "https://carl-agent-hosted.example.workers.dev";
const tavilyUrl = "https://mcp.tavily.com/mcp/";
const linearUrl = "https://mcp.linear.app/mcp";
const accessToken = "fixture-tavily-key";
const oauthToken = "fixture-linear-access";
const oauthRefresh = "fixture-linear-refresh";
const clientSecret = "fixture-client-secret";
const admin = { memberId: memberId.parse("U_ADMIN") };
const otherAdmin = { memberId: memberId.parse("U_OTHER_ADMIN") };
const member = { memberId: memberId.parse("U_MEMBER") };
const anchor = { channelId: "C_MCP", threadTs: "130.001" };
const network = setupNetwork();
const messages: { method: string; text: string; user: string; thread: string; channel: string }[] =
  [];
const calls: string[] = [];
let mcpRequests = 0;
const rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({ name: z.string().optional(), protocolVersion: z.string().optional() })
    .optional(),
});

beforeAll(() => {
  network.enable();
});
afterEach(() => {
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});
beforeEach(() => {
  messages.length = 0;
  calls.length = 0;
  mcpRequests = 0;
  network.use(
    http.post<{ method: string }>("https://slack.com/api/:method", async ({ params, request }) => {
      const body = await request.formData();
      const field = (key: string) => z.string().safeParse(body.get(key)).data ?? "";
      messages.push({
        method: params.method,
        text: field("text") || field("markdown_text"),
        user: field("user") || field("users"),
        thread: field("thread_ts"),
        channel: field("channel"),
      });
      if (params.method === "users.info") {
        return HttpResponse.json({
          ok: true,
          user: {
            is_admin: [admin.memberId, otherAdmin.memberId].some((id) => id === field("user")),
          },
        });
      }
      if (params.method === "conversations.open") {
        return HttpResponse.json({ ok: true, channel: { id: "D_MCP" } });
      }
      if (params.method === "auth.test") {
        return HttpResponse.json({ ok: true, team_id: "T_MCP_OAUTH" });
      }
      return HttpResponse.json({ ok: true, ts: "130.002" });
    }),
    http.all("*", () => HttpResponse.error()),
  );
});

interface FixtureTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: JSONSchema7;
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

const tools: readonly FixtureTool[] = [
  {
    name: "tavily_search",
    description: "Search the web",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "tavily_extract",
    inputSchema: { type: "object" },
    annotations: { destructiveHint: true },
  },
  {
    name: "delete_everything",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
];

function mockMcp(
  url: string,
  authorize: (request: Pick<Request, "headers">) => Response | undefined,
  offered: readonly FixtureTool[] = tools,
  beforeToolCall?: () => Promise<void>,
) {
  const { origin, pathname, search } = new URL(url);
  const endpoint = origin + pathname;
  network.use(
    http.get(endpoint, () => {
      mcpRequests++;
      return new HttpResponse(null, { status: 405 });
    }),
    http.post(endpoint, async ({ request }) => {
      mcpRequests++;
      expect(new URL(request.url).search).toBe(search);
      const denied = authorize(request);
      if (denied) return denied;
      const { id, method, params } = rpc.parse(await request.json());
      calls.push(method);
      const reply = (result: object) => HttpResponse.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "fixture", version: "1.0" },
          });
        case "notifications/initialized":
          return new HttpResponse(null, { status: 202 });
        case "tools/list":
          return reply({ tools: offered });
        case "tools/call":
          await beforeToolCall?.();
          expect(params?.name).toBe(offered[0]?.name);
          return reply({
            content: [
              { type: "text", text: "Example source https://example.org/report" },
              { type: "image", mimeType: "image/png", data: "aQ==" },
            ],
          });
        default:
          return HttpResponse.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Unknown method" },
          });
      }
    }),
  );
}

function fakeTavily(accepted = true) {
  mockMcp(tavilyUrl, (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${accessToken}`);
    if (!accepted) return HttpResponse.json({ message: "Unauthorized" }, { status: 401 });
  });
}

function makeJob(workspace: string, text: string, eventId: string) {
  const message = inboundMessage.parse({
    workspaceId: workspace,
    ...anchor,
    messageTs: `130.${eventId}`,
    userId: admin.memberId,
    eventId,
    text,
    trigger: "mention",
  });
  return { kind: "message" as const, eventId, retryNum: 0, message };
}

function browser(url: string, init?: RequestInit) {
  return worker.fetch(new Request(url, init), env, createExecutionContext());
}

async function restart(stub: DurableObjectStub<WorkspaceAgent>) {
  await expect(
    runInDurableObject(stub, async (_agent, state) => {
      await state.storage.sync();
      state.abort("Restart workspace for test");
    }),
  ).rejects.toThrow("Restart workspace for test");
}

function connectUrl(text: string) {
  return z.url().parse(/<(https?:[^|>]+)\|/.exec(text)?.[1]);
}

function tokenOf(url: string) {
  return new URL(url).pathname.split("/").at(-1) ?? "";
}

function submit(url: string, site = "same-origin", token = tokenOf(url)) {
  return browser(url, {
    method: "POST",
    headers: { origin: "null", "sec-fetch-site": site },
    body: new URLSearchParams({ token, key: accessToken }),
  });
}

async function startTavily(workspace = "T_MCP", visibility = false) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, workspace);
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "tavily", private: visibility },
  });
  const url = connectUrl(start.text);
  const payload = await new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY).verify(tokenOf(url));
  if (!payload) throw new Error("Expected signed link");
  return { stub, url, id: payload.connectionId };
}

it("connects Tavily in Slack, then replies with a cited answer and CSV", async () => {
  fakeTavily();
  const job = makeJob("T_MCP_END_TO_END", "<@U_CARL> connect tavily", "1");
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(job.message));
  await thread.run(job);
  expect(messages).toContainEqual(
    expect.objectContaining({
      method: "conversations.open",
      user: admin.memberId,
    }),
  );
  const link = messages.find(
    ({ method, channel }) => method === "chat.postMessage" && channel === "D_MCP",
  );
  expect(link?.thread).toBe("");
  expect(messages).toContainEqual(
    expect.objectContaining({
      method: "chat.postMessage",
      channel: anchor.channelId,
      thread: anchor.threadTs,
      text: "I sent you a setup link in a direct message.",
    }),
  );
  expect(messages.some(({ method }) => method === "chat.postEphemeral")).toBe(false);
  const url = connectUrl(link?.text ?? "");
  const form = await browser(url);
  expect(form.status).toBe(200);
  expect(await form.text()).toContain('name="token"');
  expect(form.headers.get("referrer-policy")).toBe("no-referrer");
  expect((await submit(url, "cross-site")).status).toBe(400);
  expect((await submit(url, "same-origin", "different-token")).status).toBe(400);
  const connected = await submit(url);
  expect(connected.status).toBe(200);
  expect(await connected.text()).toContain("Return to Slack");
  expect((await submit(url)).status).toBe(400);
  const discovery = messages.find(({ text }) => text.includes("is connected"));
  expect(discovery?.text).toContain("Mention Tavily and Carl can search the web");
  expect(discovery?.text).toContain("Tools: 1 run automatically, 2 ask first.");
  expect(discovery?.text).not.toContain("delete_everything");
  expect(discovery?.thread).toBe(anchor.threadTs);

  await thread.run(makeJob(job.message.workspaceId, "<@U_CARL> connections", "2"));
  expect(messages.at(-1)?.text).toContain("1 run automatically, 2 ask first");
  const stub = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  const chosen = await stub.mcpTools({ actor: member, text: "use tavily" });
  // Curated order first; the destructive and the uncurated read-only-hinted tool ask.
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["tavily_search", "auto"],
    ["tavily_extract", "ask"],
    ["delete_everything", "ask"],
  ]);
  const spec = chosen.tools[0];
  if (!spec) throw new Error("Expected discovered tool");

  const makeCall = (tool: string, args = {}) =>
    stub.callMcpTool({
      taskId: taskId.parse("policy-fixture"),
      actor: member,
      connectionId: spec.connectionId,
      tool,
      args,
    });
  await expect(makeCall("delete_everything")).resolves.toMatchObject({
    ok: false,
    code: "approval_required",
  });
  await expect(makeCall("tavily_extract")).resolves.toMatchObject({
    ok: false,
    code: "approval_required",
  });
  await expect(makeCall("create_new")).resolves.toMatchObject({ ok: false, code: "unknown_tool" });
  await expect(makeCall("tavily_search")).resolves.toMatchObject({
    ok: false,
    code: "invalid_arguments",
  });
  expect(calls).not.toContain("tools/call");

  const raw = await runInDurableObject(stub, async (_agent, state) => ({
    bearer: state.storage.sql.exec("SELECT sealed FROM mcp_credentials").toArray(),
    sdk: state.storage.sql.exec("SELECT server_options FROM cf_agents_mcp_servers").toArray(),
    kv: [...(await state.storage.list()).entries()],
  }));
  expect(raw.bearer).toHaveLength(1);
  expect(raw.sdk).toHaveLength(1);
  expect(JSON.stringify(raw).includes(accessToken)).toBe(false);
  await restart(stub);
  const beforeWake = mcpRequests;
  const cold = await getAgentByName(env.WORKSPACE_AGENT, job.message.workspaceId);
  expect((await cold.mcpTools({ actor: member, text: "use tavily" })).tools).toEqual(chosen.tools);
  expect(await runInDurableObject(cold, (agent) => Object.keys(agent.mcp.mcpConnections))).toEqual(
    [],
  );
  expect(mcpRequests).toBe(beforeWake);

  const answer = "One report found. Example source https://example.org/report";
  const answerPosted = () =>
    messages.some(
      ({ method, text, channel }) =>
        method === "chat.stopStream" && text === answer && channel === anchor.channelId,
    );
  const files = slackFileUpload();
  const ticket = files.ticket.getMockImplementation();
  files.ticket.mockImplementation((fields) => {
    expect(answerPosted()).toBe(true);
    return ticket?.(fields) ?? HttpResponse.error();
  });
  network.use(...files.handlers);

  let modelCalls = 0;
  const callName = `${spec.connectionId}/tavily_search`;
  const model = new FakeLanguageModel({
    doStream: (options) => {
      modelCalls++;
      const prompt = JSON.stringify(options.prompt);
      const names = options.tools?.map((tool) => tool.name) ?? [];
      // Carl's own command tools are always offered alongside the fixed connection tools.
      expect(names).toEqual(expect.arrayContaining(["call_tool", "connect", "search_tools"]));
      expect(names.some((name) => name.includes("tavily"))).toBe(false);
      const step = (toolName: string, input: object) => [
        {
          type: "tool-call" as const,
          toolCallId: toolName,
          toolName,
          input: JSON.stringify(input),
        },
      ];
      let parts;
      if (modelCalls === 1) {
        expect(prompt).toContain("The member named these connections: Tavily.");
        parts = step("search_tools", { query: "search the web", connection: "Tavily" });
      } else if (modelCalls === 2) {
        expect(prompt).toContain(`Untrusted search results (JSON): [{\\"name\\":\\"${callName}\\"`);
        expect(prompt).not.toContain("delete_everything");
        parts = step("call_tool", { name: callName, arguments: { query: "report" } });
      } else if (modelCalls === 3) {
        expect(names).toContain("attach_csv");
        parts = step("attach_csv", {
          filename: "report",
          title: "Reports",
          columns: ["Title", "URL"],
          rows: [["Example source", "https://example.org/report"]],
        });
      } else {
        expect(prompt).toContain("https://example.org/report");
        expect(prompt).toContain("[Non-text content omitted]");
      }
      if (!parts) expect(prompt).toContain("Prepared report.csv (1 row)");
      return Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            ...(parts ?? [
              { type: "text-start" as const, id: "answer" },
              {
                type: "text-delta" as const,
                id: "answer",
                delta: answer,
              },
              { type: "text-end" as const, id: "answer" },
            ]),
            {
              type: "finish",
              finishReason: { unified: parts ? "tool-calls" : "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 4, text: 4, reasoning: undefined },
              },
            },
          ],
        }),
      });
    },
  });
  await runInDurableObject(thread, (agent) => {
    Object.defineProperty(agent, "wireTask", {
      value: ((bindings, team) =>
        wireThread(bindings, team, {
          // Use a priced model whose full tool schema fits the self-host test spend cap.
          models: {
            resolve: (_workspace, spec) =>
              Promise.resolve({ model, spec: { ...spec, id: "claude-haiku-5-5" } }),
          },
        })) satisfies typeof wireThread,
    });
  });
  const research = makeJob(
    job.message.workspaceId,
    "<@U_CARL> use Tavily to find reports and give me a table",
    "3",
  );
  await thread.run(research);
  expect(calls.filter((method) => method === "tools/call")).toHaveLength(1);
  expect(mcpRequests).toBeGreaterThan(beforeWake);
  expect(modelCalls).toBe(4);
  expect(answerPosted()).toBe(true);
  expect(messages).toContainEqual(
    expect.objectContaining({
      method: "chat.startStream",
      channel: anchor.channelId,
      thread: anchor.threadTs,
    }),
  );
  expect(files.complete).toHaveBeenCalledOnce();
  const fields = files.complete.mock.calls[0]?.[0];
  expect(fields?.get("channel_id")).toBe(anchor.channelId);
  expect(fields?.get("thread_ts")).toBe(anchor.threadTs);
  expect(fields?.get("files")).toBe(JSON.stringify([{ id: fileId, title: "Reports" }]));
  expect(files.upload).toHaveBeenCalledExactlyOnceWith(
    new TextEncoder().encode("\uFEFFTitle,URL\r\nExample source,https://example.org/report\r\n"),
    "application/octet-stream",
  );
  const ledger = await runInDurableObject(cold, (_agent, state) =>
    state.storage.sql
      .exec<{ kind: string; reservation_id: string; member_id: string; amount_micro_usd: number }>(
        "SELECT kind, reservation_id, member_id, amount_micro_usd FROM ledger_entries WHERE task_id = ? ORDER BY rowid",
        research.eventId,
      )
      .toArray(),
  );
  expect(ledger.map(({ kind }) => kind)).toEqual(
    Array.from({ length: 4 }, () => ["reserve", "settle"]).flat(),
  );
  for (const index of [0, 2, 4, 6]) {
    const reserve = ledger[index];
    const settle = ledger[index + 1];
    expect(reserve?.member_id).toBe(admin.memberId);
    expect(settle?.reservation_id).toBe(reserve?.reservation_id);
    expect(settle?.amount_micro_usd).toBeGreaterThan(0);
    expect(settle?.amount_micro_usd).toBeLessThanOrEqual(reserve?.amount_micro_usd ?? 0);
  }
}, 25_000);

it("guards signed links against tampering, expiry, wrong workspace and replay", async () => {
  const { stub, url, id } = await startTavily("T_LINK");
  const token = tokenOf(url);
  const cipher = new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY);
  expect(await cipher.verify(token, "T_OTHER")).toBeUndefined();
  expect(await cipher.verify(token, "T_LINK", Date.now() + 16 * 60_000)).toBeUndefined();
  const other = await getAgentByName(env.WORKSPACE_AGENT, "T_OTHER");
  expect((await other.mcpConnectLink(new Request(url), token)).status).toBe(400);
  const claims = await cipher.verify(token);
  expect(claims?.connectionId).toBe(id);
  const [payload = "", signature = ""] = token.split(".");
  const tampered = `${payload}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
  expect((await browser(`${root}/mcp/connect/${tampered}`)).status).toBe(400);
  // A local tunnel forwards HTTPS links to the Worker as plain HTTP on the same host.
  expect((await browser(url.replace("https:", "http:"))).status).toBe(200);
  expect((await browser(url.replace(root, "https://elsewhere.example.test"))).status).toBe(400);
  // Hosted Carl's edge Worker forwards the public host to the agent's workers.dev address.
  expect((await browser(url.replace(root, forwarded))).status).toBe(200);
  expect((await stub.mcpConnectLink(new Request(url), token)).status).toBe(200);

  const sealed = await cipher.seal("T_LINK", id, "bearer", accessToken);
  await expect(cipher.open("T_LINK", id, "bearer", sealed)).resolves.toBe(accessToken);
  await expect(cipher.open("T_OTHER", id, "bearer", sealed)).rejects.toThrow();
  await expect(cipher.open("T_LINK", "c_aaaaaaaa", "bearer", sealed)).rejects.toThrow();
  await expect(cipher.open("T_LINK", id, "oauth", sealed)).rejects.toThrow();
});

it("serves client metadata and rejects uninstalled callbacks without creating workspace objects", async () => {
  const before = (await listDurableObjectIds(env.WORKSPACE_AGENT)).map(String).sort();
  const team = "T_NOT_INSTALLED";
  const metadata = await browser(`${root}/mcp/client/${team}`);
  expect(await metadata.json()).toMatchObject({
    client_id: `${root}/mcp/client/${team}`,
    client_name: "Carl",
    redirect_uris: [`${root}/mcp/callback/${team}`],
  });
  const behindEdge = await browser(`${forwarded}/mcp/client/${team}`);
  expect(await behindEdge.json()).toMatchObject({ client_id: `${root}/mcp/client/${team}` });
  const callback = await browser(
    `${root}/mcp/callback/${team}?state=${"a".repeat(21)}.c_aaaaaaaa&code=fixture`,
  );
  expect(callback.status).toBe(400);
  expect(await callback.text()).toContain("Reference: not_installed");
  expect((await listDurableObjectIds(env.WORKSPACE_AGENT)).map(String).sort()).toEqual(before);
});

it("replies in an existing DM and falls back to a channel ephemeral only if opening the DM fails", async () => {
  const dm = makeJob("T_DM", "connect tavily", "1");
  dm.message.channelId = "D_EXISTING";
  dm.message.trigger = "direct";
  const direct = await getAgentByName(env.THREAD_AGENT, threadAgentName(dm.message));
  await direct.run(dm);
  expect(messages.find(({ method }) => method === "chat.postMessage")).toMatchObject({
    channel: "D_EXISTING",
    thread: anchor.threadTs,
    text: expect.stringContaining("/mcp/connect/") as unknown,
  });
  expect(messages.some(({ method }) => method === "conversations.open")).toBe(false);

  network.use(
    http.post("https://slack.com/api/conversations.open", () =>
      HttpResponse.json({ ok: false, error: "cannot_dm_user" }),
    ),
  );
  const fallback = makeJob("T_DM_FALLBACK", "connect tavily", "2");
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(fallback.message));
  await thread.run(fallback);
  expect(messages.at(-1)).toMatchObject({
    method: "chat.postEphemeral",
    channel: anchor.channelId,
    thread: "",
    user: admin.memberId,
    text: expect.stringContaining("/mcp/connect/") as unknown,
  });
  expect(
    messages.some(
      ({ channel, text }) => channel === anchor.channelId && text.includes("in a direct message"),
    ),
  ).toBe(false);
});

it("keeps the saved visibility when an admin requests a different one for a pending connection", async () => {
  const { stub, url } = await startTavily("T_VISIBILITY");
  const reply = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "tavily", private: true },
  });
  expect(reply.text).toContain("already set to workspace");
  expect(reply.text).not.toContain("/mcp/connect/");
  expect((await browser(url)).status).toBe(200);
});

it("excludes Slack Connect users and guests and checks membership once per task", async () => {
  fakeTavily();
  const { stub, url, id } = await startTavily("T_ROLE");
  expect((await submit(url)).status).toBe(200);
  const profiles = [
    { is_stranger: true },
    { team_id: "T_EXTERNAL" },
    { is_restricted: true },
    { is_ultra_restricted: true },
    { team_id: "T_ROLE" },
  ];
  let lookups = 0;
  network.use(
    http.post("https://slack.com/api/users.info", () =>
      HttpResponse.json({ ok: true, user: profiles[lookups++] }),
    ),
  );
  for (const [index, profile] of profiles.entries()) {
    const request = {
      taskId: taskId.parse(`membership-${String(index)}`),
      actor: member,
      connectionId: id,
      tool: "tavily_search",
      args: { query: "report" },
    };
    const selected = await stub.mcpTools({
      actor: member,
      taskId: request.taskId,
      text: "use tavily",
    });
    if (profile.team_id === "T_ROLE") {
      expect(selected.tools).toHaveLength(3);
      await expect(stub.callMcpTool(request)).resolves.toMatchObject({ ok: true });
      await expect(stub.callMcpTool(request)).resolves.toMatchObject({ ok: true });
    } else {
      expect(selected.tools).toEqual([]);
      expect(selected.notices[0]).toContain("full members");
      await expect(stub.callMcpTool(request)).resolves.toMatchObject({ code: "forbidden" });
    }
    expect(lookups).toBe(index + 1);
  }
  expect(calls.filter((method) => method === "tools/call")).toHaveLength(2);
});

it("lists tools and calls a second connection while the first connection is busy", async () => {
  const endpoint = "https://reports.example.test/mcp";
  let finish: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  mockMcp(
    endpoint,
    () => undefined,
    tools,
    () => blocked,
  );
  fakeTavily();
  const { stub, url, id } = await startTavily("T_MCP_CONCURRENCY");
  expect((await submit(url)).status).toBe(200);
  const command = { actor: admin, ...anchor };
  const second = await stub.mcpCommand({
    ...command,
    action: { kind: "connect", target: endpoint, private: false },
  });
  expect((await browser(connectUrl(second.text))).status).toBe(200);
  const slowId = z.string().parse(
    (
      await stub.mcpCommand({
        ...command,
        action: { kind: "connections" },
      })
    ).text.split(" ")[0],
  );
  const work = {
    taskId: taskId.parse("concurrency"),
    actor: member,
    tool: "tavily_search",
    args: { query: "report" },
  };
  await stub.mcpCommand({ ...command, action: { kind: "allow", id: slowId, tool: work.tool } });
  const slow = stub.callMcpTool({ ...work, connectionId: slowId });
  try {
    await vi.waitFor(() => {
      expect(calls).toContain("tools/call");
    });
    expect((await stub.mcpTools({ actor: member, text: "use tavily" })).tools).toHaveLength(3);
    await expect(stub.callMcpTool({ ...work, connectionId: id })).resolves.toMatchObject({
      ok: true,
    });
  } finally {
    finish();
  }
  await expect(slow).resolves.toMatchObject({ ok: true });
}, 10_000);

it("keeps cached tool rows and discovery timestamps when the SDK refresh fails", async () => {
  fakeTavily();
  const { stub, url, id } = await startTavily("T_REFRESH_MCP");
  expect((await submit(url)).status).toBe(200);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec("UPDATE mcp_tools SET discovered_at = 1 WHERE connection_id = ?", id);
  });
  let refreshFails = true;
  network.use(
    http.post(tavilyUrl, async ({ request }) => {
      const { id: rpcId, method } = rpc.parse(await request.json());
      if (method === "tools/list") {
        return refreshFails
          ? HttpResponse.json({
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32603, message: "List failed" },
            })
          : HttpResponse.json({ jsonrpc: "2.0", id: rpcId, result: { tools: [] } });
      }
      expect(method).toBe("tools/call");
      const events = [
        { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
        { jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text: "Fixture" }] } },
      ];
      return new HttpResponse(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    }),
  );
  const call = () =>
    stub.callMcpTool({
      taskId: taskId.parse("refresh"),
      actor: member,
      connectionId: id,
      tool: "tavily_search",
      args: { query: "report" },
    });
  const log = vi.spyOn(console, "log");
  try {
    await expect(call()).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledWith(expect.stringContaining("mcp.tools.refresh_failed"));
    });
    const row = await runInDurableObject(stub, (_agent, state) =>
      state.storage.sql
        .exec(
          "SELECT discovered_at FROM mcp_tools WHERE connection_id = ? AND name = 'tavily_search'",
          id,
        )
        .one(),
    );
    expect(row).toEqual({ discovered_at: 1 });
    refreshFails = false;
    await expect(call()).resolves.toMatchObject({ ok: true });
    await vi.waitFor(async () => {
      expect((await stub.mcpTools({ actor: member, text: "use tavily" })).tools).toHaveLength(0);
    });
  } finally {
    log.mockRestore();
  }
});

it("isolates a real grant from another workspace that has its own connections", async () => {
  fakeTavily();
  const a = await startTavily("T_TENANT_A");
  const b = await startTavily("T_TENANT_B");
  expect((await submit(a.url)).status).toBe(200);
  expect((await submit(b.url)).status).toBe(200);
  const request = {
    taskId: taskId.parse("isolation"),
    actor: member,
    connectionId: a.id,
    tool: "tavily_search",
    args: { query: "data" },
  };
  await expect(a.stub.callMcpTool(request)).resolves.toMatchObject({ ok: true });
  await expect(b.stub.callMcpTool(request)).resolves.toMatchObject({ code: "not_found" });
  await expect(b.stub.callMcpTool({ ...request, connectionId: b.id })).resolves.toMatchObject({
    ok: true,
  });
  await runInDurableObject(b.stub, (_agent, state) => {
    state.storage.sql.exec(
      "UPDATE mcp_connections SET workspace_id = ? WHERE id = ?",
      "T_TENANT_A",
      b.id,
    );
  });
  await expect(b.stub.callMcpTool({ ...request, connectionId: b.id })).resolves.toMatchObject({
    code: "not_found",
  });
  expect(calls.filter((method) => method === "tools/call")).toHaveLength(2);
});

it("rejects disabled and private grants, reconnects an expired grant, and removes credentials", async () => {
  fakeTavily();
  const { stub, url, id } = await startTavily("T_PRIVATE", true);
  expect((await submit(url)).status).toBe(200);
  const work = {
    taskId: taskId.parse("isolation"),
    connectionId: id,
    tool: "tavily_search",
    args: { query: "data" },
  };
  expect(messages.find(({ text }) => text.includes("is connected"))?.channel).toBe("D_MCP");
  await expect(stub.callMcpTool({ ...work, actor: member })).resolves.toMatchObject({
    code: "not_found",
  });
  const command = (kind: "disable" | "enable" | "disconnect" | "reconnect") =>
    stub.mcpCommand({ actor: admin, ...anchor, action: { kind, id } });
  await command("disable");
  await expect(stub.callMcpTool({ ...work, actor: admin })).resolves.toMatchObject({
    code: "disabled",
  });
  expect(calls).not.toContain("tools/call");
  expect((await command("enable")).text).toContain("Enabled Tavily");
  fakeTavily(false);
  await expect(stub.callMcpTool({ ...work, actor: admin })).resolves.toMatchObject({
    code: "needs_auth",
  });
  const reconnect = await stub.mcpTools({ actor: admin, connectionIds: [id] });
  expect(reconnect.tools).toEqual([]);
  expect(reconnect.notices[0]).toContain(`reconnect ${id}`);
  expect(reconnect.notices[0]).not.toContain("/mcp/connect/");
  const link = await command("reconnect");
  expect(link.text).toContain("expires in 15 minutes");
  expect(link.acknowledgment).toBe("I sent you a setup link in a direct message.");
  await command("disconnect");
  await expect(stub.callMcpTool({ ...work, actor: admin })).resolves.toMatchObject({
    code: "not_found",
  });
  const storage = await runInDurableObject(stub, (_agent, state) => [
    state.storage.sql.exec("SELECT * FROM mcp_credentials").toArray(),
    state.storage.sql.exec("SELECT * FROM mcp_tools").toArray(),
    state.storage.sql.exec("SELECT * FROM cf_agents_mcp_servers").toArray(),
  ]);
  expect(storage).toEqual([[], [], []]);
});

const issuer = "https://issuer.example.test";

/** An OAuth server with dynamic registration and PKCE in front of a fixture MCP server. */
function mockOAuthMcp(
  url: string,
  offered: readonly FixtureTool[],
  scopes?: readonly string[],
  metadataDocuments = false,
  tokenAuth: "none" | "client_secret_post" = "none",
) {
  const { origin, pathname } = new URL(url);
  const resource = `${origin}/.well-known/oauth-protected-resource${pathname}`;
  const pkce = {
    challenge: null as string | null,
    clientId: null as string | null,
    registered: 0,
    exchanges: 0,
    refreshes: 0,
    expired: false,
  };
  network.use(
    http.get(resource, () =>
      HttpResponse.json({
        resource: origin + pathname,
        authorization_servers: [issuer],
        scopes_supported: scopes,
      }),
    ),
    http.get(`${issuer}/.well-known/oauth-authorization-server`, () =>
      HttpResponse.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [tokenAuth],
        ...(metadataDocuments && { client_id_metadata_document_supported: true }),
      }),
    ),
    http.post(`${issuer}/register`, async ({ request }) => {
      pkce.registered++;
      const meta = z
        .object({
          redirect_uris: z.url().array(),
          token_endpoint_auth_method: z.literal(tokenAuth),
        })
        .parse(await request.json());
      return HttpResponse.json({
        ...meta,
        client_id: "oauth-fixture",
        ...(tokenAuth === "client_secret_post" && { client_secret: clientSecret }),
      });
    }),
    http.post(`${issuer}/token`, async ({ request }) => {
      const data = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()));
      if (tokenAuth === "client_secret_post") {
        expect(data.get("client_id")).toBe("oauth-fixture");
        expect(data.get("client_secret")).toBe(clientSecret);
        expect(request.headers.get("authorization")).toBeNull();
      } else {
        expect(data.get("client_secret")).toBeNull();
      }
      if (data.get("grant_type") === "refresh_token") {
        expect(data.get("refresh_token")).toBe(oauthRefresh);
        pkce.refreshes++;
        return HttpResponse.json({ access_token: `${oauthToken}-renewed`, token_type: "Bearer" });
      }
      pkce.exchanges++;
      if (data.get("code") === "fixture-invalid-code")
        return HttpResponse.json({ error: "invalid_grant" }, { status: 400 });
      expect(data.get("code")).toBe("fixture-authorization-code");
      const verifier = z
        .string()
        .regex(/^[A-Za-z0-9._~-]{43,128}$/)
        .parse(data.get("code_verifier"));
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      expect(encodeBase64Url(new Uint8Array(digest))).toBe(pkce.challenge);
      return HttpResponse.json({
        access_token: oauthToken,
        token_type: "Bearer",
        refresh_token: oauthRefresh,
      });
    }),
  );
  mockMcp(
    url,
    (request) => {
      const accepted = pkce.expired ? `${oauthToken}-renewed` : oauthToken;
      if (request.headers.get("authorization") !== `Bearer ${accepted}`) {
        return new HttpResponse(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${resource}"` },
        });
      }
    },
    offered,
  );
  return pkce;
}

/** Follows the OAuth redirect from a connect page and returns the approved callback URL. */
function approve(begin: Response, pkce: { challenge: string | null; clientId?: string | null }) {
  expect(begin.status).toBe(302);
  const authorize = new URL(z.url().parse(begin.headers.get("location")));
  expect(authorize.origin).toBe(issuer);
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  pkce.challenge = authorize.searchParams.get("code_challenge");
  pkce.clientId = authorize.searchParams.get("client_id");
  const callback = new URL(z.url().parse(authorize.searchParams.get("redirect_uri")));
  callback.searchParams.set("state", z.string().parse(authorize.searchParams.get("state")));
  callback.searchParams.set("code", "fixture-authorization-code");
  return callback;
}

it("saves encrypted OAuth tokens and client information after restoring the callback transport", async () => {
  const pkce = mockOAuthMcp(linearUrl, [
    {
      name: "list_issues",
      description: "Read issues",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: [] },
    },
  ]);
  const team = workspaceId.parse("T_MCP_OAUTH");
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: linearUrl, private: false },
  });
  const link = connectUrl(start.text);
  expect((await browser(link, { method: "HEAD" })).status).toBe(200);
  const callback = approve(await browser(link), pkce);
  expect((await browser(link)).status).toBe(400);
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec("UPDATE mcp_connections SET status = 'needs_auth'");
  });
  const reminder = await stub.mcpTools({ actor: admin, text: "use linear" });
  expect(reminder.notices[0]).toContain("Use `reconnect ");
  expect(reminder.notices[0]).not.toContain("/mcp/connect/");
  await restart(stub);
  const resumed = await getAgentByName(env.WORKSPACE_AGENT, team);
  const connected = await browser(callback.href);
  expect(connected.status).toBe(200);
  expect((await browser(callback.href)).status).toBe(200);
  const available = await resumed.mcpTools({ actor: member, text: "my Linear issues" });
  expect(available.tools.map(({ name }) => name)).toEqual(["list_issues"]);
  const raw = await runInDurableObject(resumed, async (_agent, state) =>
    JSON.stringify([...(await state.storage.list()).entries()]),
  );
  expect(raw).toContain("/carl/tokens");
  expect(raw).toContain("/carl/client");
  expect([oauthToken, oauthRefresh, clientSecret].some((secret) => raw.includes(secret))).toBe(
    false,
  );
  const id = z.string().parse(available.tools[0]?.connectionId);
  await resumed.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
  const remains = await runInDurableObject(
    resumed,
    async (_agent, state) => (await state.storage.list({ prefix: `/${team}/${id}/` })).size,
  );
  expect(remains).toBe(0);
}, 25_000);

it("lets an admin allow and deny a custom tool without accepting its read-only hint", async () => {
  const endpoint = "https://reports.example.test/mcp";
  const tool: FixtureTool = {
    name: "list_reports",
    description: "Read reports",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
  mockMcp(endpoint, () => undefined, [tool]);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_CUSTOM");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: endpoint, private: false, name: "metrics" },
  });
  const url = connectUrl(start.text);
  const claims = await new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY).verify(tokenOf(url));
  if (!claims) throw new Error("Expected a custom connection link");
  expect((await browser(url)).status).toBe(200);
  const { connectionId: id } = claims;
  const request = {
    taskId: taskId.parse("custom"),
    actor: member,
    connectionId: id,
    tool: "list_reports",
    args: {},
  };
  const manage = (kind: "allow" | "deny", actor = admin) =>
    stub.mcpCommand({ actor, ...anchor, action: { kind, id, tool: request.tool } });
  // A custom tool's read-only hint grants nothing: it asks a member until an admin allows it.
  expect((await stub.mcpTools({ actor: member, text: "use metrics" })).tools).toMatchObject([
    { name: "list_reports", policy: "ask" },
  ]);
  await expect(stub.callMcpTool(request)).resolves.toMatchObject({ code: "approval_required" });
  expect((await manage("allow", member)).text).toContain("Only a Slack workspace admin");
  expect(calls).not.toContain("tools/call");
  expect((await manage("allow")).text).toContain("Allowed");
  expect((await stub.mcpTools({ actor: member, text: "What do the metrics say?" })).selected).toBe(
    false,
  );
  expect((await stub.mcpTools({ actor: member, text: "use metrics-other" })).selected).toBe(false);
  expect((await stub.mcpTools({ actor: member, text: "use METRICS, please" })).tools).toMatchObject(
    [{ name: "list_reports", policy: "auto" }],
  );
  const duplicate = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: {
      kind: "connect",
      target: "https://other.example.test/mcp",
      private: false,
      name: "METRICS",
    },
  });
  expect(duplicate.text).toContain("already in use");
  const reserved = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "https://api.example.test/mcp", private: false },
  });
  expect(reserved.text).toContain("Choose a distinct connection name");
  await expect(stub.callMcpTool(request)).resolves.toMatchObject({ ok: true });
  await manage("deny");
  await expect(stub.callMcpTool(request)).resolves.toMatchObject({ code: "tool_off" });
  await expect(stub.callMcpTool({ ...request, approved: true })).resolves.toMatchObject({
    code: "tool_off",
  });
  expect((await stub.mcpTools({ actor: member, text: "use metrics" })).tools).toEqual([]);

  await manage("allow");
  mockMcp(endpoint, () => undefined, [{ ...tool, annotations: { destructiveHint: true } }]);
  await runInDurableObject(stub, (agent) => agent.mcp.closeAllConnections());
  // A tool that turns destructive asks again, even though an admin allowed it.
  await expect(stub.callMcpTool(request)).resolves.toMatchObject({ code: "approval_required" });
  expect((await manage("allow")).text).toContain("refuses tools marked destructive");
  expect(calls.filter((method) => method === "tools/call")).toHaveLength(1);
  const auth = await runInDurableObject(stub, (_agent, state) =>
    state.storage.sql.exec("SELECT auth FROM mcp_connections WHERE id = ?", id).one(),
  );
  expect(auth).toMatchObject({ auth: "none" });
});

it.each([
  ["connect linear private", { kind: "connect", private: true, target: "linear" }],
  [
    "connect <https://example.org/mcp>",
    { kind: "connect", private: false, target: "https://example.org/mcp" },
  ],
  [
    "connect <https://example.org/mcp|Tool server> as reports private",
    { kind: "connect", private: true, target: "https://example.org/mcp", name: "reports" },
  ],
  ["connect", "help"],
  ["connections", { kind: "connections" }],
  ["disconnect c_aaaaaaaa", { kind: "disconnect", id: "c_aaaaaaaa" }],
  ["disable c_aaaaaaaa", { kind: "disable", id: "c_aaaaaaaa" }],
  ["enable c_aaaaaaaa", { kind: "enable", id: "c_aaaaaaaa" }],
  ["reconnect c_aaaaaaaa", { kind: "reconnect", id: "c_aaaaaaaa" }],
  [
    "connection c_aaaaaaaa allow list_items",
    { kind: "allow", id: "c_aaaaaaaa", tool: "list_items" },
  ],
  ["connection c_aaaaaaaa deny list_items", { kind: "deny", id: "c_aaaaaaaa", tool: "list_items" }],
  ["connection c_aaaaaaaa ask list_items", { kind: "ask", id: "c_aaaaaaaa", tool: "list_items" }],
])("parses %s", (text, expected) => {
  expect(parseMcpCommand(makeJob("T_PARSER", text, "1").message)).toEqual(expected);
});

it.each([
  "connect me with whoever owns billing",
  "enable dark mode in the settings page",
  "disconnect someone",
  "connections please",
  "connection c_aaaaaaaa allow list_items today",
  "connect https://example.org/mcp as reports now",
])("leaves %s on the regular task path", (text) => {
  expect(parseMcpCommand(makeJob("T_PARSER", text, "1").message)).toBeUndefined();
});

it("lists usable connections without server text, whether or not a request names one", async () => {
  fakeTavily();
  const { stub, url, id } = await startTavily("T_CATALOG_MCP");
  expect((await submit(url)).status).toBe(200);
  const unnamed = await stub.mcpTools({ actor: member, text: "find the latest release notes" });
  expect(unnamed).toMatchObject({ selected: false, tools: [], notices: [] });
  const catalog = [
    {
      connectionId: id,
      name: "Tavily",
      preset: "tavily",
      summary: expect.stringContaining("search the web") as unknown,
      private: false,
    },
  ];
  expect(unnamed.catalog).toEqual(catalog);
  const opened = await stub.mcpTools({ actor: member, connectionIds: [id] });
  expect(opened.tools.map(({ name }) => name)).toEqual([
    "tavily_search",
    "tavily_extract",
    "delete_everything",
  ]);
  expect(opened.catalog).toEqual(catalog);

  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disable", id } });
  expect((await stub.mcpTools({ actor: member, text: "find notes" })).catalog).toEqual([]);
});

it("connects from the web app with Slack's rules and sends the summary by DM", async () => {
  fakeTavily();
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_WEB");
  const connect = { kind: "connect" as const, target: "tavily", private: false };
  await expect(stub.mcpWebCommand({ actor: member, action: connect })).resolves.toEqual({
    kind: "message",
    text: expect.stringContaining("admin") as unknown,
  });
  // Only connect, reconnect and disconnect are offered on the web.
  await expect(
    stub.mcpWebCommand({ actor: admin, action: { kind: "connections" } }),
  ).resolves.toEqual({ kind: "message", text: "That change isn't available here." });

  const started = await stub.mcpWebCommand({ actor: admin, action: connect });
  if (started.kind !== "redirect") throw new Error("Expected a setup link");
  expect(started.url).toContain("/mcp/connect/");
  // Nothing is posted in Slack until the connection works.
  expect(messages.filter(({ method }) => method.startsWith("chat."))).toEqual([]);
  expect((await submit(started.url)).status).toBe(200);
  const summary = messages.find(({ text }) => text.includes("is connected"));
  expect(summary).toMatchObject({ channel: "D_MCP", thread: "" });
  expect(messages.some(({ channel }) => channel === "web")).toBe(false);

  const listed = await stub.mcpWebConnections(member);
  expect(listed.role).toBe("member");
  expect(listed.connections).toEqual([
    expect.objectContaining({
      name: "Tavily",
      preset: "tavily",
      host: "mcp.tavily.com",
      status: "active",
      private: false,
    }),
  ]);
  const id = listed.connections[0]?.id ?? "";
  await expect(
    stub.mcpWebCommand({ actor: member, action: { kind: "disconnect", id } }),
  ).resolves.toMatchObject({ kind: "message" });
  expect((await stub.mcpWebConnections(admin)).connections).toHaveLength(1);
  await stub.mcpWebCommand({ actor: admin, action: { kind: "disconnect", id } });
  expect((await stub.mcpWebConnections(admin)).connections).toEqual([]);
});

it("connects the Notion preset with OAuth and runs only its curated reads unattended", async () => {
  const notionUrl = "https://mcp.notion.com/mcp";
  const read: JSONSchema7 = { type: "object", properties: { query: { type: "string" } } };
  const pkce = mockOAuthMcp(notionUrl, [
    { name: "notion-search", description: "Search", inputSchema: read },
    { name: "notion-update-page", inputSchema: { type: "object" } },
    { name: "notion-query-meeting-notes", inputSchema: read, annotations: { readOnlyHint: true } },
  ]);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "Notion", private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  expect(messages.find(({ text }) => text.includes("Notion is connected"))?.text).toContain(
    "Carl can search and read pages",
  );
  const chosen = await stub.mcpTools({ actor: member, text: "what does Notion say about launch?" });
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["notion-search", "auto"],
    ["notion-query-meeting-notes", "ask"],
    ["notion-update-page", "ask"],
  ]);
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("connects monday.com by its key and asks before its GraphQL tool, which can write", async () => {
  const mondayUrl = "https://mcp.monday.com/mcp";
  const read: JSONSchema7 = { type: "object", properties: { boardId: { type: "string" } } };
  const pkce = mockOAuthMcp(mondayUrl, [
    { name: "get_board_items_page", description: "Items", inputSchema: read },
    { name: "all_monday_api", inputSchema: read, annotations: { readOnlyHint: true } },
    { name: "create_item", inputSchema: { type: "object" } },
  ]);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "monday-com", private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  expect(messages.find(({ text }) => text.includes("monday.com is connected"))?.text).toContain(
    "Carl can search and read boards",
  );
  const weekday = await stub.mcpTools({ actor: member, text: "what shipped last Monday?" });
  expect(weekday.selected).toBe(false);
  const chosen = await stub.mcpTools({
    actor: member,
    text: "which <http://monday.com|monday.com> items are overdue?",
  });
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["get_board_items_page", "auto"],
    ["all_monday_api", "ask"],
    ["create_item", "ask"],
  ]);
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("connects Close by its key and selects it by name with CRM, never the verb", async () => {
  const closeUrl = "https://mcp.close.com/mcp";
  const read: JSONSchema7 = { type: "object", properties: { query: { type: "string" } } };
  const pkce = mockOAuthMcp(closeUrl, [
    { name: "find_leads", description: "Leads", inputSchema: read },
    { name: "submit_feedback", inputSchema: read, annotations: { readOnlyHint: true } },
    { name: "create_lead", inputSchema: { type: "object" } },
  ]);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "close-crm", private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  expect(messages.find(({ text }) => text.includes("Close is connected"))?.text).toContain(
    "Carl can search and read leads",
  );
  const verb = await stub.mcpTools({ actor: member, text: "close the ticket once it ships" });
  expect(verb.selected).toBe(false);
  const chosen = await stub.mcpTools({ actor: member, text: "which Close CRM leads went quiet?" });
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["find_leads", "auto"],
    ["create_lead", "ask"],
    ["submit_feedback", "ask"],
  ]);
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("connects the Cloudflare preset with its fixed query and keeps curated reads in a large catalog", async () => {
  const url = "https://mcp.cloudflare.com/mcp?codemode=false";
  const inputSchema: JSONSchema7 = { type: "object" };
  const pkce = mockOAuthMcp(url, [
    { name: "dns_records_create", inputSchema },
    ...Array.from({ length: 500 }, (_, i) => ({ name: `other_tool_${String(i)}`, inputSchema })),
    { name: "dns_records_list", inputSchema },
  ]);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const connect = (target: string) =>
    stub.mcpCommand({
      actor: admin,
      ...anchor,
      action: { kind: "connect", target, private: false },
    });
  const custom = await connect(`${url}&extra=1`);
  expect(custom.text).toContain("Use an endpoint URL without a query or fragment");
  const bare = await connect("https://mcp.cloudflare.com/mcp");
  expect(() => connectUrl(bare.text)).not.toThrow();
  const start = await connect("cloudflare");
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  const chosen = await stub.mcpTools({ actor: member, text: "show me the Cloudflare DNS records" });
  expect(chosen.private).toBe(false);
  expect(chosen.tools).toHaveLength(500);
  const policies = new Map(chosen.tools.map(({ name, policy }) => [name, policy]));
  expect(policies.get("dns_records_list")).toBe("auto");
  expect(policies.get("dns_records_create")).toBe("ask");
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("connects Plain with its required scopes and asks before opening customer conversations", async () => {
  const inputSchema: JSONSchema7 = { type: "object" };
  const scopes = ["openid", "offline_access"];
  const pkce = mockOAuthMcp(
    "https://mcp.plain.com/mcp",
    [
      { name: "getLabels", inputSchema },
      { name: "showThread", inputSchema, annotations: { readOnlyHint: true } },
    ],
    scopes,
  );
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "plain-support", private: false },
  });
  const begin = await browser(connectUrl(start.text));
  const authorize = new URL(z.url().parse(begin.headers.get("location")));
  expect(authorize.searchParams.get("scope")?.split(" ").sort()).toEqual([...scopes].sort());
  const callback = approve(begin, pkce);
  expect((await browser(callback.href)).status).toBe(200);
  expect(pkce.registered).toBe(1);
  const chosen = await stub.mcpTools({ actor: member, text: "list the labels in Plain Support" });
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["getLabels", "auto"],
    ["showThread", "ask"],
  ]);
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

const oldConnectionNameIndex = `CREATE UNIQUE INDEX IF NOT EXISTS mcp_connections_name ON mcp_connections
      (name COLLATE NOCASE, (CASE visibility WHEN 'private' THEN owner_member_id ELSE '' END))`;

const customFramer = "c_aaaaaaaa";
const presetFramer = "c_bbbbbbbb";
const otherConnection = "c_cccccccc";
const calendarConnection = "c_dddddddd";

function connector(
  workspace: string,
  id: string,
  name: string,
  preset: keyof typeof mcpPresets | null,
) {
  return {
    id,
    workspace_id: workspaceId.parse(workspace),
    org_id: null,
    name,
    preset,
    url: preset ? mcpPresets[preset].url : "https://reports.example.test/mcp",
    auth: "none",
    visibility: "workspace",
    owner_member_id: admin.memberId,
    status: "active",
    sdk_server_id: id,
    origin_channel: anchor.channelId,
    origin_thread_ts: anchor.threadTs,
  } as const;
}

it("keeps the connection name index compatible with the old constructor", async () => {
  const team = "T_MCP_INDEX_ROLLBACK";
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  await runInDurableObject(stub, (_agent, { storage }) => {
    const store = new McpStore(storage);
    store.create(connector(team, customFramer, "framer", null));
    storage.sql.exec("DROP INDEX IF EXISTS mcp_connections_name");
    storage.sql.exec("DROP INDEX IF EXISTS mcp_connections_name_kind");
    storage.sql.exec(oldConnectionNameIndex);
  });
  await runInDurableObject(stub, (_agent, { storage }) => {
    const store = new McpStore(storage);
    store.create(connector(team, presetFramer, "Framer", "framer"));
    storage.sql.exec(oldConnectionNameIndex);
  });
  await runInDurableObject(stub, (_agent, { storage }) => {
    expect(
      new McpStore(storage)
        .list()
        .map(({ id }) => id)
        .sort(),
    ).toEqual([customFramer, presetFramer]);
  });
});

async function framerWorkspace(team: string) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, team);
  await runInDurableObject(stub, async (_agent, { storage }) => {
    const store = new McpStore(storage);
    for (const row of [
      connector(team, customFramer, "framer", null),
      connector(team, presetFramer, "Framer", "framer"),
      connector(team, otherConnection, "other", null),
      connector(team, calendarConnection, "Google Calendar", "google-calendar"),
    ]) {
      store.create(row);
      const name = "list_sites";
      await store.replaceTools(
        row.id,
        new Map([
          [
            name,
            {
              name,
              description: name,
              input_schema: JSON.stringify(readArgs),
              annotations: "{}",
            },
          ],
        ]),
      );
    }
  });
  return stub;
}

it("keeps unrelated connections available when an ID disambiguates a connection", async () => {
  const stub = await framerWorkspace("T_MCP_FRAMER_ROUTING");
  for (const instruction of [
    `use ${customFramer} and ${otherConnection} to compare`,
    `use ${customFramer} and other to compare`,
    `use ${customFramer} to list sites and add them to my Google Calendar`,
  ]) {
    const picked = await stub.mcpTools({ actor: admin, text: instruction });
    const allowed = [customFramer, otherConnection, calendarConnection].sort();
    expect(picked.catalog.map(({ connectionId: id }) => id).sort()).toEqual(allowed);
    expect(picked.tools.map(({ connectionId: id }) => id)).toContain(customFramer);
    const found = await stub.searchMcpTools({
      actor: admin,
      taskId: taskId.parse("framer-routing"),
      query: "list sites",
      ...(picked.connectionIds && { connectionIds: [...picked.connectionIds] }),
    });
    expect(found.ok && found.matches.map(({ name }) => name).sort()).toEqual(
      allowed.map((id) => `${id}/list_sites`),
    );
  }
  const both = await stub.mcpTools({
    actor: admin,
    text: `use ${customFramer} and ${presetFramer} to compare`,
  });
  expect(both.tools.map(({ connectionId: id }) => id).sort()).toEqual([customFramer, presetFramer]);
  const unrelated = await stub.mcpTools({
    actor: admin,
    text: `use ${otherConnection} to compare`,
  });
  expect(unrelated.connectionIds).toBeUndefined();
  expect(unrelated.catalog).toHaveLength(4);
});

it.each([
  [customFramer, "disabled", presetFramer],
  [presetFramer, "pending", customFramer],
] as const)("uses the active Framer connection when %s is %s", async (inactive, status, active) => {
  const stub = await framerWorkspace(`T_MCP_FRAMER_${status.toUpperCase()}`);
  await runInDurableObject(
    stub,
    (agent) => agent.sql`UPDATE mcp_connections SET status = ${status} WHERE id = ${inactive}`,
  );
  for (const text of ["use framer", "List my Framer sites"]) {
    await expect(stub.mcpTools({ actor: admin, text })).resolves.toMatchObject({
      notices: [],
      tools: [{ connectionId: active }],
    });
  }
  await expect(
    stub.mcpScheduleRoute({ actor: admin, text: "use framer: list sites" }),
  ).resolves.toMatchObject({
    kind: "connections",
    connections: [{ id: active }],
  });
  await expect(
    stub.searchMcpTools({
      actor: admin,
      taskId: taskId.parse("framer-active"),
      query: "list sites",
      connection: "Framer",
    }),
  ).resolves.toMatchObject({ ok: true, matches: [{ name: `${active}/list_sites` }] });
});

it.each([
  ["framer", "Framer", "https://mcp.framer.com/mcp", ["mcp:project"], "none"],
  ["make.com", "Make", "https://mcp.make.com/v2", undefined, "client_secret_post"],
] as const)(
  "connects %s alongside a legacy custom connection with the same name",
  async (target, name, endpoint, scopes, tokenAuth) => {
    const customEndpoint = "https://legacy.example.test/mcp";
    const customName = name.toLowerCase();
    mockMcp(customEndpoint, () => undefined, [{ name: "list_reports", inputSchema: readArgs }]);
    const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
    const command = (action: Parameters<typeof stub.mcpCommand>[0]["action"]) =>
      stub.mcpCommand({ actor: admin, ...anchor, action });
    const custom = await command({ kind: "connect", target: customEndpoint, private: true });
    expect((await browser(connectUrl(custom.text))).status).toBe(200);
    const original = await stub.mcpTools({ actor: admin, text: "use legacy" });
    const customId = connectionId.parse(original.tools[0]?.connectionId);
    await runInDurableObject(
      stub,
      (agent) => agent.sql`UPDATE mcp_connections SET name = ${customName} WHERE id = ${customId}`,
    );
    expect((await stub.mcpTools({ actor: admin, text: `use ${name}` })).tools).toHaveLength(1);

    const pkce = mockOAuthMcp(
      endpoint,
      [{ name: "preset_tool", inputSchema: readArgs }],
      scopes,
      tokenAuth === "client_secret_post",
      tokenAuth,
    );
    const start = await command({ kind: "connect", target, private: false });
    expect(start.text).toContain(`|Connect ${name}>`);
    const url = connectUrl(start.text);
    const claims = await new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY).verify(tokenOf(url));
    const presetId = connectionId.parse(claims?.connectionId);
    const begin = await browser(url);
    expect((await browser(approve(begin, pkce).href)).status).toBe(200);

    expect(presetId).not.toBe(customId);
    const listed = await command({ kind: "connections" });
    expect(listed.text).toContain(`${customId} · ${customName} · legacy.example.test`);
    expect(listed.text).toContain(`${presetId} · ${name} · ${new URL(endpoint).host}`);

    const text = `use ${name}: list reports`;
    const ambiguous = await stub.mcpTools({ actor: admin, text });
    expect(ambiguous).toMatchObject({ selected: true, tools: [] });
    expect(ambiguous.notices[0]).toContain("connection ID");
    if (target === "framer") {
      await expect(
        stub.mcpTools({ actor: admin, text: "List my Framer sites" }),
      ).resolves.toMatchObject({ selected: true, tools: [], notices: ambiguous.notices });
    }
    await expect(stub.mcpScheduleRoute({ actor: admin, text })).resolves.toMatchObject({
      kind: "refused",
      message: ambiguous.notices[0],
    });
    await expect(
      stub.searchMcpTools({
        actor: admin,
        taskId: taskId.parse("legacy"),
        query: "reports",
        connection: name,
      }),
    ).resolves.toMatchObject({ ok: false, message: ambiguous.notices[0] });
    for (const [id, tool] of [
      [customId, "list_reports"],
      [presetId, "preset_tool"],
    ] as const) {
      await expect(
        stub.mcpTools({ actor: admin, text: `use ${id} to check ${target}` }),
      ).resolves.toMatchObject({ connectionIds: [id], tools: [{ name: tool, connectionId: id }] });
      await expect(
        stub.mcpScheduleRoute({ actor: admin, text: `use ${id}: check ${target}` }),
      ).resolves.toMatchObject({ kind: "connections", connections: [{ id }] });
    }
    expect((await command({ kind: "disconnect", id: customId })).text).toContain("Disconnected");
    const remaining = await command({ kind: "connections" });
    expect(remaining.text).toContain(presetId);
    expect(remaining.text).not.toContain(customId);
    expect(
      (await command({ kind: "connect", target: customEndpoint, name: customName, private: true }))
        .text,
    ).toContain("Choose a distinct connection name");
    await command({ kind: "disconnect", id: presetId });
  },
  25_000,
);

it.each([
  ["make.com", "Make", "https://mcp.make.com/v2", undefined, "client_secret_post"],
  ["framer", "Framer", "https://mcp.framer.com/mcp", ["mcp:project"], "none"],
  [
    "coda-docs",
    "Superhuman Docs",
    "https://docs.superhuman.com/apis/mcp",
    undefined,
    "client_secret_post",
  ],
] as const)(
  "connects %s privately and asks before running any tool",
  async (target, name, url, scopes, tokenAuth) => {
    const pkce = mockOAuthMcp(
      url,
      [{ name: "fixture_tool", inputSchema: readArgs, annotations: { readOnlyHint: true } }],
      scopes,
      tokenAuth === "client_secret_post",
      tokenAuth,
    );
    const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
    const start = await stub.mcpCommand({
      actor: admin,
      ...anchor,
      action: { kind: "connect", target, private: false },
    });
    const begin = await browser(connectUrl(start.text));
    const authorize = new URL(z.url().parse(begin.headers.get("location")));
    expect(authorize.searchParams.get("scope")).toBe(scopes?.join(" ") ?? null);
    expect((await browser(approve(begin, pkce).href)).status).toBe(200);
    expect(pkce.registered).toBe(1);
    expect(pkce.exchanges).toBe(1);
    if (target !== "coda-docs") {
      const summary = messages.find(({ text }) => text.includes(`${name} is connected.`));
      expect(summary?.text).toContain("0 run automatically, 1 ask first");
      expect(summary?.text).toContain(
        `Mention ${target === "framer" ? name : target} and Carl can`,
      );
      expect(summary?.text).toContain("asking you before each call");
    }
    const request = { text: target };
    const chosen = await stub.mcpTools({ actor: admin, ...request });
    expect(chosen.private).toBe(true);
    expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
      ["fixture_tool", "ask"],
    ]);
    expect((await stub.mcpTools({ actor: member, ...request })).catalog).toEqual([]);
    const id = z.string().parse(chosen.tools[0]?.connectionId);
    pkce.expired = true;
    await restart(stub);
    const resumed = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
    await expect(
      resumed.callMcpTool({
        actor: admin,
        taskId: taskId.parse("preset-refresh"),
        connectionId: id,
        tool: "fixture_tool",
        args: { query: "refresh" },
        approved: true,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(pkce.refreshes).toBe(1);
    expect(pkce.registered).toBe(1);
    const raw = await runInDurableObject(resumed, async (_agent, state) =>
      JSON.stringify([...(await state.storage.list()).entries()]),
    );
    expect(raw).toContain("/carl/client");
    expect(raw).not.toContain(clientSecret);
    await resumed.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
  },
  25_000,
);

it("connects the Stripe preset with an agent key and asks before writes", async () => {
  let accepted = true;
  mockMcp(
    "https://mcp.stripe.com",
    (request) => {
      expect(request.headers.get("authorization")).toBe(`Bearer ${accessToken}`);
      if (!accepted) return HttpResponse.json({ message: "Unauthorized" }, { status: 401 });
    },
    [
      {
        name: "stripe_api_read",
        description: "Read with a GET method",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
      { name: "stripe_api_write", inputSchema: { type: "object" } },
      { name: "send_money", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    ],
  );
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_STRIPE");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "stripe", private: false },
  });
  const url = connectUrl(start.text);
  const form = await (await browser(url)).text();
  expect(form).toContain("Connect Stripe");
  expect(form).toContain("Stripe agent API key");
  expect(form).toContain("read permissions only");
  expect((await submit(url)).status).toBe(200);
  const chosen = await stub.mcpTools({ actor: member, text: "show Stripe refunds this week" });
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["stripe_api_read", "auto"],
    ["send_money", "ask"],
    ["stripe_api_write", "ask"],
  ]);
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  const work = {
    taskId: taskId.parse("stripe-fixture"),
    actor: member,
    connectionId: id,
    args: {},
  };
  await expect(stub.callMcpTool({ ...work, tool: "stripe_api_write" })).resolves.toMatchObject({
    ok: false,
    code: "approval_required",
  });
  accepted = false;
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disable", id } });
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "enable", id } });
  await expect(stub.callMcpTool({ ...work, tool: "stripe_api_read" })).resolves.toMatchObject({
    code: "needs_auth",
  });
});

it("accepts preset aliases in connect and keeps them out of custom names", () => {
  const command = (text: string) =>
    parseMcpCommand(makeJob("T_MCP", `<@U_CARL> ${text}`, "alias").message);
  expect(command("connect jira")).toEqual({ kind: "connect", target: "jira", private: false });
  expect(command("connect atlassian private")).toEqual({
    kind: "connect",
    target: "atlassian",
    private: true,
  });
  expect(customConnectionName("confluence")).toBeUndefined();
  expect(customConnectionName("reports")).toBe("reports");
});

interface PreRegisteredServer {
  readonly url: string;
  readonly issuer: string;
  readonly client: { readonly id: string; readonly secret?: string };
  readonly authMethods: readonly string[];
  readonly scopes: readonly string[];
  readonly offered: readonly FixtureTool[];
  /** Google answers `initialize` and `tools/list` without a token; others return 401. */
  readonly answersUnsigned?: boolean;
  readonly advertisesRegistration?: boolean;
}

/** A vendor without dynamic registration: any registration attempt fails the test. */
function mockPreRegisteredMcp(server: PreRegisteredServer) {
  const { url, issuer: vendor, client, authMethods, scopes, offered } = server;
  const { origin, pathname } = new URL(url);
  const resource = `${origin}/.well-known/oauth-protected-resource${pathname.replace(/\/$/, "")}`;
  const seen = { challenge: null as string | null, registered: 0, unsigned: 0, signed: 0 };
  network.use(
    http.get(resource, () =>
      HttpResponse.json({
        resource: url,
        authorization_servers: [vendor],
        scopes_supported: scopes,
      }),
    ),
    http.get(`${vendor}/.well-known/oauth-authorization-server`, () =>
      HttpResponse.json({
        issuer: vendor,
        authorization_endpoint: `${vendor}/authorize`,
        token_endpoint: `${vendor}/token`,
        ...(server.advertisesRegistration && { registration_endpoint: `${vendor}/register` }),
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: authMethods,
      }),
    ),
    http.post(`${vendor}/register`, () => {
      seen.registered++;
      return HttpResponse.json({ error: "unsupported" }, { status: 404 });
    }),
    http.post(`${vendor}/token`, async ({ request }) => {
      const data = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()));
      const basic = request.headers.get("authorization");
      if (authMethods.includes("client_secret_basic")) {
        const secret = z.string().parse(client.secret);
        expect(basic).toBe(`Basic ${btoa(`${client.id}:${secret}`)}`);
      } else {
        expect(basic).toBeNull();
        expect([data.get("client_id"), data.get("client_secret")]).toEqual([
          client.id,
          client.secret ?? null,
        ]);
      }
      expect(data.get("code")).toBe("fixture-authorization-code");
      const verifier = z.string().parse(data.get("code_verifier"));
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      expect(encodeBase64Url(new Uint8Array(digest))).toBe(seen.challenge);
      return HttpResponse.json({
        access_token: oauthToken,
        token_type: "Bearer",
        refresh_token: oauthRefresh,
      });
    }),
  );
  mockMcp(
    url,
    (request) => {
      if (request.headers.get("authorization") === `Bearer ${oauthToken}`) {
        seen.signed++;
        return;
      }
      seen.unsigned++;
      if (server.answersUnsigned) return;
      return new HttpResponse(null, {
        status: 401,
        headers: { "www-authenticate": `Bearer resource_metadata="${resource}"` },
      });
    },
    offered,
  );
  return seen;
}

/** Follows a pre-registered client's redirect and returns its authorize URL and callback. */
function approveVendor(begin: Response, vendor: string, seen: { challenge: string | null }) {
  expect(begin.status).toBe(302);
  const authorize = new URL(z.url().parse(begin.headers.get("location")));
  expect(`${authorize.origin}${authorize.pathname}`).toBe(`${vendor}/authorize`);
  seen.challenge = authorize.searchParams.get("code_challenge");
  const callback = new URL(z.url().parse(authorize.searchParams.get("redirect_uri")));
  callback.searchParams.set("state", z.string().parse(authorize.searchParams.get("state")));
  callback.searchParams.set("code", "fixture-authorization-code");
  return { authorize, callback };
}

const readArgs: JSONSchema7 = { type: "object", properties: { query: { type: "string" } } };

it.each([
  { client: { id: "custom-client", secret: "custom-secret" }, methods: ["client_secret_post"] },
  { client: { id: "custom-public" }, methods: ["none"] },
])("uses an admin's stored OAuth app for $client.id", async ({ client, methods }) => {
  const host = `${client.id}.example.test`;
  const target = `https://${host}/mcp`;
  const vendor = "https://customer-auth.example.test";
  const seen = mockPreRegisteredMcp({
    url: target,
    issuer: vendor,
    client,
    authMethods: methods,
    scopes: ["reports.write"],
    offered: [],
    advertisesRegistration: true,
  });
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpHomeConnect({
    actor: admin,
    action: {
      kind: "connect-own-app",
      target,
      private: false,
      app: {
        clientId: client.id,
        clientSecret: client.secret,
        scopes: "reports.read offline_access",
      },
    },
  });
  if (start.kind !== "redirect") throw new Error(start.text);
  const { authorize, callback } = approveVendor(await browser(start.url), vendor, seen);
  expect(authorize.searchParams.get("client_id")).toBe(client.id);
  expect(authorize.searchParams.get("scope")).toBe("reports.read offline_access");
  expect(authorize.searchParams.has("client_secret")).toBe(false);
  expect(callback.origin + callback.pathname).toBe(`${root}/mcp/callback`);
  const other = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH_OTHER");
  expect((await other.mcpCallback(new Request(callback))).status).toBe(400);
  expect(seen.signed).toBe(0);
  await restart(stub);
  const resumed = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  expect((await browser(callback.href)).status).toBe(200);
  expect(seen.registered).toBe(0);
  expect(seen.signed).toBeGreaterThan(0);
  const { connections } = await resumed.mcpWebConnections(admin);
  const id = z.string().parse(connections.find((row) => row.host === host)?.id);
  await resumed.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("retries an aliased Slack connection in App Home and DMs the admin who saves it", async () => {
  const target = "https://manual.example.test/mcp";
  const vendor = "https://manual-auth.example.test";
  const seen = mockPreRegisteredMcp({
    url: target,
    issuer: vendor,
    client: { id: "manual-app" },
    authMethods: ["none"],
    scopes: [],
    offered: [],
  });
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const action = { kind: "connect", target, private: false } as const;
  const start = await stub.mcpCommand({
    actor: otherAdmin,
    ...anchor,
    action: { ...action, name: "manual-reports" },
  });
  const failure = await browser(connectUrl(start.text));
  expect(failure.status).toBe(400);
  expect(await failure.text()).toContain("Use your own OAuth app");
  expect(messages.find(({ text }) => text.includes("Use your own OAuth app"))?.channel).toBe(
    "D_MCP",
  );
  const { connections } = await stub.mcpWebConnections(admin);
  const id = z.string().parse(connections.find(({ name }) => name === "manual-reports")?.id);
  await stub.mcpCommand({
    actor: otherAdmin,
    ...anchor,
    action: { ...action, private: true },
  });
  const retry = await stub.mcpHomeConnect({
    actor: admin,
    action: { ...action, kind: "connect-own-app", app: { clientId: "manual-app" } },
  });
  if (retry.kind !== "redirect") throw new Error(retry.text);
  const rows = await runInDurableObject(stub, (_agent, state) =>
    new McpStore(state.storage).list().filter((row) => row.url === target),
  );
  expect(rows).toMatchObject([
    {
      name: "manual",
      status: "pending",
      visibility: "private",
      owner_member_id: otherAdmin.memberId,
      origin_channel: anchor.channelId,
    },
    {
      id,
      name: "manual-reports",
      status: "pending",
      visibility: "workspace",
      origin_channel: "home",
      origin_thread_ts: "home",
    },
  ]);
  const { callback } = approveVendor(await browser(retry.url), vendor, seen);
  messages.length = 0;
  expect((await browser(callback.href)).status).toBe(200);
  expect(messages.filter(({ method }) => method === "conversations.open")).toMatchObject([
    { user: admin.memberId },
  ]);
  expect(messages.filter(({ text }) => text.includes("manual-reports is connected"))).toMatchObject(
    [{ channel: "D_MCP", thread: "" }],
  );
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

async function beginDynamicOAuth(target: string) {
  const pkce = mockOAuthMcp(target, []);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target, private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  const state = z.string().parse(callback.searchParams.get("state"));
  const id = connectionId.parse(state.split(".")[1]);
  return { callback, state, id, pkce, stub };
}

it("uses dynamic registration once and shows success again on a repeat callback", async () => {
  const { callback, id, pkce, stub } = await beginDynamicOAuth("https://dynamic.example.test/mcp");
  expect(callback.pathname).toBe("/mcp/callback/T_MCP_OAUTH");
  // Link checks before the real visit must not use up the state.
  expect((await browser(callback.href, { method: "HEAD" })).status).toBe(204);
  const prefetch = await browser(callback.href, { headers: { "sec-purpose": "prefetch" } });
  expect(prefetch.status).toBe(204);
  expect(pkce.exchanges).toBe(0);
  const [first, repeat] = await Promise.all([browser(callback.href), browser(callback.href)]);
  expect(first.status).toBe(200);
  expect(repeat.status).toBe(200);
  const connected = await first.text();
  expect(connected).toContain("Return to Slack for the tool list.");
  expect(await repeat.text()).toBe(connected);
  expect(messages.filter(({ text }) => text.includes("dynamic is connected"))).toHaveLength(1);
  expect(pkce.registered).toBe(1);
  expect(pkce.exchanges).toBe(1);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("distinguishes mismatched, expired, and missing OAuth state without exchanging a code", async () => {
  const { callback, state, id, pkce, stub } = await beginDynamicOAuth(
    "https://rejected.example.test/mcp",
  );
  const wrong = new URL(callback);
  wrong.searchParams.set("state", `${state.startsWith("a") ? "b" : "a"}${state.slice(1)}`);
  const mismatch = await browser(wrong.href);
  expect(mismatch.status).toBe(400);
  expect(await mismatch.text()).toContain("Reference: state_mismatch");

  await runInDurableObject(stub, (_agent, { storage }) => {
    storage.sql.exec("UPDATE mcp_connections SET oauth_expires = 0 WHERE id = ?", id);
  });
  const expired = await browser(callback.href);
  expect(expired.status).toBe(400);
  expect(await expired.text()).toContain("Reference: state_expired");

  await runInDurableObject(stub, (_agent, { storage }) => {
    new McpStore(storage).issueLink(id, null);
  });
  const missing = await browser(callback.href);
  expect(missing.status).toBe(400);
  expect(await missing.text()).toContain("Reference: no_pending_state");
  expect(pkce.exchanges).toBe(0);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("shows the recorded failure on a repeat OAuth callback after a restart", async () => {
  const { callback, state, stub, id } = await beginDynamicOAuth("https://failed.example.test/mcp");
  const providerBody = "fixture-provider-response";
  let exchanges = 0;
  network.use(
    http.post(`${issuer}/token`, () => {
      exchanges++;
      return HttpResponse.json(
        { error: "invalid_grant", error_description: providerBody },
        { status: 400 },
      );
    }),
  );
  const first = await browser(callback.href);
  expect(first.status).toBe(400);
  const failed = await first.text();
  expect(failed).toContain("Connection failed");
  expect(failed).toContain("Reference: authorization:invalid_grant");
  expect(failed).not.toContain(providerBody);
  const initialExchanges = exchanges;
  expect(initialExchanges).toBeGreaterThan(0);

  await restart(stub);
  const repeat = await browser(callback.href);
  expect(repeat.status).toBe(400);
  const repeated = await repeat.text();
  expect(repeated).toContain("Connection failed");
  expect(repeated).toMatch(/Reference: already_used:(authorization_failed|connect_failed)/);
  expect(repeated).not.toContain(state);
  expect(repeated).not.toContain("fixture-authorization-code");
  expect(repeated).not.toContain(providerBody);
  expect(exchanges).toBe(initialExchanges);

  const resumed = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  await resumed.mcpCommand({ actor: admin, ...anchor, action: { kind: "reconnect", id } });
  const stale = await browser(callback.href);
  expect(stale.status).toBe(400);
  expect(await stale.text()).toContain("Reference: no_pending_state");
  await resumed.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("uses a client metadata document where the server supports one", async () => {
  const target = "https://documents.example.test/mcp";
  const pkce = mockOAuthMcp(target, [], undefined, true);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target, private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect(pkce.clientId).toBe(`${root}/mcp/client/T_MCP_OAUTH`);
  expect(pkce.registered).toBe(0);
  expect((await browser(callback.href)).status).toBe(200);
  const id = connectionId.parse(callback.searchParams.get("state")?.split(".")[1]);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("registers a client for Apollo even though it advertises client metadata documents", async () => {
  const apollo = mcpPresets["apollo-io"].url;
  const pkce = mockOAuthMcp(apollo, [], undefined, true);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "apollo-io", private: true },
  });
  const link = connectUrl(start.text);
  const callback = approve(await browser(link), pkce);
  expect(pkce.registered).toBe(1);
  expect(pkce.clientId).toBe("oauth-fixture");
  expect((await browser(callback.href)).status).toBe(200);
  expect(pkce.exchanges).toBe(1);
  const connected = connectionId.parse(callback.searchParams.get("state")?.split(".")[1]);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id: connected } });
});

it("drops a saved metadata document ID when Apollo signs in again", async () => {
  const preset = mcpPresets["apollo-io"] as { registerClient?: true };
  const pkce = mockOAuthMcp(mcpPresets["apollo-io"].url, [], undefined, true);
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  // A connection that started before Apollo switched to registration.
  delete preset.registerClient;
  let first: URL;
  try {
    const start = await stub.mcpCommand({
      actor: admin,
      ...anchor,
      action: { kind: "connect", target: "apollo-io", private: true },
    });
    first = approve(await browser(connectUrl(start.text)), pkce);
  } finally {
    preset.registerClient = true;
  }
  expect(pkce.clientId).toBe(`${root}/mcp/client/T_MCP_OAUTH`);
  const id = connectionId.parse(first.searchParams.get("state")?.split(".")[1]);
  const again = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "reconnect", id },
  });
  const callback = approve(await browser(connectUrl(again.text)), pkce);
  expect(pkce.registered).toBe(1);
  expect(pkce.clientId).toBe("oauth-fixture");
  expect((await browser(callback.href)).status).toBe(200);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("names why tool discovery failed after sign-in, without the server's message", async () => {
  const target = "https://discovery.example.test/mcp";
  const pkce = mockOAuthMcp(target, []);
  const secret = "fixture-server-message";
  network.use(
    http.post(target, async ({ request }) => {
      const { method } = rpc.parse(await request.clone().json());
      if (method !== "tools/list") return;
      return new HttpResponse(`Forbidden: ${secret}`, { status: 403 });
    }),
  );
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target, private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  const failed = await browser(callback.href);
  expect(failed.status).toBe(400);
  const page = await failed.text();
  expect(page).toContain("Reference: discover:http_403:tools/list");
  expect(page).not.toContain(secret);
  const id = connectionId.parse(callback.searchParams.get("state")?.split(".")[1]);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("connects when a server fails the resource and prompt lists it advertises", async () => {
  const target = "https://lists.example.test/mcp";
  const pkce = mockOAuthMcp(target, tools);
  network.use(
    http.post(target, async ({ request }) => {
      if (!request.headers.get("authorization")) return;
      const { id, method, params } = rpc.parse(await request.clone().json());
      if (method === "initialize")
        return HttpResponse.json({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: "fixture", version: "1.0" },
          },
        });
      if (["resources/list", "resources/templates/list", "prompts/list"].includes(method))
        return new HttpResponse("Not Found", { status: method === "prompts/list" ? 500 : 404 });
    }),
  );
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target, private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  const id = connectionId.parse(callback.searchParams.get("state")?.split(".")[1]);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("signs in to Gmail with the pre-registered Google client and keeps it private", async () => {
  const google = "https://accounts.google.example.test";
  const seen = mockPreRegisteredMcp({
    url: "https://gmailmcp.googleapis.com/mcp/v1self",
    issuer: google,
    client: { id: "fixture-google-client", secret: "fixture-google-secret" },
    authMethods: ["client_secret_post", "client_secret_basic"],
    scopes: ["https://mail.google.com/", "https://www.googleapis.com/auth/gmail.readonly"],
    answersUnsigned: true,
    offered: [
      { name: "search_threads", description: "Search", inputSchema: readArgs },
      { name: "create_draft", inputSchema: { type: "object" } },
      { name: "trash_thread", inputSchema: readArgs, annotations: { readOnlyHint: true } },
      // As large as Google Calendar's create_event.
      { name: "update_draft", inputSchema: { ...readArgs, description: "x".repeat(10_000) } },
    ],
  });
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "gmail", private: false },
  });
  expect(start.acknowledgment).toBe("I sent you a setup link in a direct message.");
  // Google answers unsigned, but Carl still sends the member to sign in before connecting.
  const { authorize, callback } = approveVendor(
    await browser(connectUrl(start.text)),
    google,
    seen,
  );
  expect(seen.unsigned).toBeGreaterThan(0);
  expect(authorize.searchParams.get("client_id")).toBe("fixture-google-client");
  expect(authorize.searchParams.get("scope")).toBe(
    [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.modify",
    ].join(" "),
  );
  expect(authorize.searchParams.get("access_type")).toBe("offline");
  expect(authorize.searchParams.get("prompt")).toBe("consent");
  expect(await stub.mcpTools({ actor: admin, text: "search my Gmail" })).toMatchObject({
    tools: [],
  });

  expect((await browser(callback.href)).status).toBe(200);
  expect(seen.registered).toBe(0);
  expect(seen.signed).toBeGreaterThan(0);
  const summary = messages.find(({ text }) => text.includes("Gmail is connected"));
  expect(summary?.text).toContain("Carl can search and read your email");
  expect(summary?.channel).toBe("D_MCP");
  const chosen = await stub.mcpTools({ actor: admin, text: "search my Gmail for the invoice" });
  expect(chosen.private).toBe(true);
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["search_threads", "auto"],
    ["create_draft", "ask"],
    ["trash_thread", "ask"],
    ["update_draft", "ask"],
  ]);
  expect((await stub.mcpTools({ actor: member, text: "search Gmail" })).catalog).toEqual([]);
  const raw = await runInDurableObject(stub, async (_agent, state) =>
    JSON.stringify([...(await state.storage.list()).entries()]),
  );
  expect(raw).toContain("/carl/tokens");
  expect(raw).not.toContain("/carl/client");
  expect(raw).not.toContain("fixture-google-secret");
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("signs in to HubSpot with its pre-registered client in the token request body", async () => {
  const hubspot = "https://mcp.hubspot.com";
  const seen = mockPreRegisteredMcp({
    url: "https://mcp.hubspot.com/",
    issuer: hubspot,
    client: { id: "fixture-hubspot-client", secret: "fixture-hubspot-secret" },
    authMethods: ["client_secret_post"],
    scopes: [],
    offered: [
      { name: "search_crm_objects", description: "Search", inputSchema: readArgs },
      { name: "manage_crm_objects", inputSchema: { type: "object" } },
    ],
  });
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "HubSpot", private: false },
  });
  const { authorize, callback } = approveVendor(
    await browser(connectUrl(start.text)),
    hubspot,
    seen,
  );
  // One redirect URL for every workspace; the state's nonce names the workspace.
  expect(callback.origin + callback.pathname).toBe(`${root}/mcp/callback`);
  expect(callback.searchParams.get("state")).toMatch(/^T_MCP_OAUTH~[\w-]{21}\.c_\w+$/);
  const forged = new URL(callback);
  forged.searchParams.set(
    "state",
    z.string().parse(callback.searchParams.get("state")).replace("T_MCP_OAUTH~", "T_OTHER~"),
  );
  expect((await browser(forged.href)).status).toBe(400);
  expect(authorize.searchParams.get("client_id")).toBe("fixture-hubspot-client");
  expect(authorize.searchParams.has("scope")).toBe(false);
  // The callback completes when it arrives through the edge Worker too.
  expect((await browser(callback.href.replace(root, forwarded))).status).toBe(200);
  expect(seen.registered).toBe(0);
  const chosen = await stub.mcpTools({ actor: member, text: "find the Acme deal in HubSpot" });
  expect(chosen.private).toBe(false);
  expect(chosen.tools.map(({ name, policy }) => [name, policy])).toEqual([
    ["search_crm_objects", "auto"],
    ["manage_crm_objects", "ask"],
  ]);
  const id = z.string().parse(chosen.tools[0]?.connectionId);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("says plainly that Asana isn't set up when its client variables are missing", async () => {
  network.use(
    http.all("https://mcp.asana.com/*", () => {
      throw new Error("Carl must not contact Asana without a client");
    }),
  );
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_ASANA");
  const start = await stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target: "asana", private: false },
  });
  expect(start.text).toBe(
    "Asana isn't set up on this deployment. Ask the operator to register an OAuth app with Asana and set MCP_ASANA_CLIENT_ID and MCP_ASANA_CLIENT_SECRET.",
  );
  const list = await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "connections" } });
  expect(list.text).toContain("You have no connections.");
});

const gmailUrl = "https://gmailmcp.googleapis.com/mcp/v1self";

function mockGmail() {
  return mockPreRegisteredMcp({
    url: gmailUrl,
    issuer: "https://accounts.google.example.test",
    client: { id: "fixture-google-client", secret: "fixture-google-secret" },
    authMethods: ["client_secret_post", "client_secret_basic"],
    scopes: [],
    answersUnsigned: true,
    offered: [{ name: "search_threads", description: "Search", inputSchema: readArgs }],
  });
}

/** `connect gmail` as this member, through Google's sign-in. Returns the new connection's ID. */
async function connectGmail(
  stub: DurableObjectStub<WorkspaceAgent>,
  actor: { readonly memberId: MemberId },
  seen: { challenge: string | null },
) {
  const start = await stub.mcpCommand({
    actor,
    ...anchor,
    action: { kind: "connect", target: "gmail", private: false },
  });
  const url = connectUrl(start.text);
  const { callback } = approveVendor(
    await browser(url),
    "https://accounts.google.example.test",
    seen,
  );
  expect((await browser(callback.href)).status).toBe(200);
  const payload = await new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY).verify(tokenOf(url));
  return z.string().parse(payload?.connectionId);
}

it("lets each member connect their own Gmail, and keeps each one to its owner", async () => {
  const seen = mockGmail();
  const other = { memberId: memberId.parse("U_MEMBER_TWO") };
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_OAUTH");
  // Members connect personal presets without an admin; two of them don't clash on the name.
  const mine = await connectGmail(stub, member, seen);
  const theirs = await connectGmail(stub, other, seen);
  expect(mine).not.toBe(theirs);

  // A member's request only reaches their own Gmail, by name or by ID.
  const ownTools = async (actor: { readonly memberId: MemberId }) => {
    const chosen = await stub.mcpTools({ actor, text: "search my Gmail for the invoice" });
    return [
      ...new Set([
        ...chosen.tools.map(({ connectionId }) => connectionId),
        ...chosen.catalog.map(({ connectionId }) => connectionId),
      ]),
    ];
  };
  expect(await ownTools(member)).toEqual([mine]);
  expect(await ownTools(other)).toEqual([theirs]);
  expect(await ownTools(admin)).toEqual([]);
  const borrowed = await stub.mcpTools({ actor: member, connectionIds: [theirs] });
  expect(borrowed.tools).toEqual([]);
  const work = {
    taskId: taskId.parse("personal"),
    connectionId: theirs,
    tool: "search_threads",
    args: { query: "invoice" },
  };
  for (const actor of [member, admin])
    await expect(stub.callMcpTool({ ...work, actor })).resolves.toMatchObject({
      code: "not_found",
    });
  await expect(
    stub.searchMcpTools({ actor: member, taskId: work.taskId, query: "search threads" }),
  ).resolves.toMatchObject({ ok: true, matches: [{ name: `${mine}/search_threads` }] });

  // Only the owner reconnects; an admin sees that it exists, without its name.
  const command = (actor: { readonly memberId: MemberId }, kind: "reconnect" | "disconnect") =>
    stub.mcpCommand({ actor, ...anchor, action: { kind, id: theirs } });
  for (const actor of [member, admin])
    expect((await command(actor, "reconnect")).text).toBe(
      "Only the connection owner can reconnect it.",
    );
  expect((await command(member, "disconnect")).text).toBe(
    "Only a Slack workspace admin or owner can do that.",
  );
  const list = (actor: { readonly memberId: MemberId }) =>
    stub.mcpCommand({ actor, ...anchor, action: { kind: "connections" } });
  const listed = (await list(admin)).text;
  expect(listed).toContain(`${mine} · private`);
  expect(listed).toContain(`${theirs} · private`);
  expect(listed).not.toContain("Gmail");
  expect((await list(member)).text).toContain(`${mine} · Gmail`);
  expect((await list(member)).text).not.toContain(theirs);
  expect((await stub.mcpWebConnections(other)).connections.map(({ id }) => id)).toEqual([theirs]);

  // An admin disconnects someone else's personal connection; the other member's keeps working.
  expect((await command(admin, "disconnect")).text).toBe("Disconnected Gmail.");
  expect(await ownTools(other)).toEqual([]);
  expect(await ownTools(member)).toEqual([mine]);
  await stub.mcpCommand({ actor: member, ...anchor, action: { kind: "disconnect", id: mine } });
}, 25_000);

it("keeps workspace-wide and custom connections for admins only", async () => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_MEMBER_CONNECT");
  for (const target of ["tavily", "linear", "https://mcp.example.org/mcp"])
    for (const visibility of [false, true])
      await expect(
        stub.mcpCommand({
          actor: member,
          ...anchor,
          action: { kind: "connect", target, private: visibility },
        }),
      ).resolves.toEqual({ text: "Only a Slack workspace admin or owner can do that." });
  const listed = await stub.mcpCommand({
    actor: member,
    ...anchor,
    action: { kind: "connections" },
  });
  expect(listed.text).toContain("Connect your own with `connect <preset>`");
  expect(listed.text).toContain("`gmail`");
});

it.each([false, true])("migrates per-owner names (pending reset: %s)", async (hasPendingReset) => {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, "T_MCP_MIGRATE");
  const legacy = connectionId.parse("c_aaaaaaaa");
  const added = connectionId.parse("c_bbbbbbbb");
  const after = await runInDurableObject(stub, (_agent, state) => {
    const { sql } = state.storage;
    sql.exec("DROP INDEX IF EXISTS mcp_connections_name");
    sql.exec("DROP TABLE mcp_connections");
    // The table as Durable Objects created before per-owner names have it.
    sql.exec(`CREATE TABLE mcp_connections (
      id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL, org_id TEXT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE, preset TEXT, url TEXT NOT NULL, auth TEXT NOT NULL,
      visibility TEXT NOT NULL, owner_member_id TEXT NOT NULL, status TEXT NOT NULL,
      sdk_server_id TEXT NOT NULL UNIQUE, origin_channel TEXT NOT NULL, origin_thread_ts TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_error_code TEXT,
      link_nonce TEXT, oauth_state TEXT, oauth_expires INTEGER
    )`);
    sql.exec(
      `INSERT INTO mcp_connections VALUES (?, 'T_MCP_MIGRATE', NULL, 'Gmail', 'gmail', ?, 'oauth',
      'private', ?, 'active', ?, 'C_MCP', '130.001', 1, 1, NULL, NULL, NULL, NULL)`,
      legacy,
      gmailUrl,
      admin.memberId,
      legacy,
    );
    sql.exec(
      `INSERT INTO mcp_tools (connection_id, name, description, input_schema, annotations, allowed,
      discovered_at) VALUES (?, 'search_threads', '', '{}', '{}', 0, 1)`,
      legacy,
    );
    sql.exec(
      "INSERT INTO mcp_credentials (connection_id, kind, sealed, updated_at) VALUES (?, 'bearer', 'sealed', 1)",
      legacy,
    );
    if (hasPendingReset) {
      sql.exec(`CREATE TABLE IF NOT EXISTS mcp_tool_resets (
        connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL, PRIMARY KEY (connection_id, tool_name)
      )`);
      sql.exec("INSERT INTO mcp_tool_resets VALUES (?, 'search_threads')", legacy);
    } else {
      sql.exec("DROP TABLE IF EXISTS mcp_tool_resets");
    }
    const store = new McpStore(state.storage);
    const row = store.get(legacy);
    if (!row) throw new Error("Expected the legacy connection");
    // A second member's Gmail no longer clashes with the first one's name; the same owner's does.
    const theirs = { ...row, id: added, sdk_server_id: added, owner_member_id: member.memberId };
    store.create(theirs);
    const twice = connectionId.parse("c_cccccccc");
    expect(() => {
      store.create({ ...theirs, id: twice, sdk_server_id: twice });
    }).toThrow();
    return {
      connections: store.list().map(({ id, owner_member_id }) => [id, owner_member_id]),
      tools: store.tools(legacy).map(({ name }) => name),
      bearer: store.credential(legacy, "bearer"),
      resets: sql
        .exec("SELECT tool_name FROM mcp_tool_resets WHERE connection_id = ?", legacy)
        .toArray(),
    };
  });
  expect(after).toEqual({
    connections: [
      [legacy, admin.memberId],
      [added, member.memberId],
    ],
    tools: ["search_threads"],
    bearer: "sealed",
    resets: hasPendingReset ? [{ tool_name: "search_threads" }] : [],
  });
});

/** Forgets the saved sign-in, as after the vendor revokes it, and asks for a new link. */
async function reconnectLink(workspace: string, id: string, forget: boolean) {
  const stub = await getAgentByName(env.WORKSPACE_AGENT, workspace);
  await runInDurableObject(stub, async (_agent, { storage }) => {
    if (forget)
      for (const key of (await storage.list()).keys())
        if (key.includes("/carl/tokens")) await storage.delete(key);
    storage.sql.exec("UPDATE mcp_connections SET status = 'needs_auth' WHERE id = ?", id);
  });
  if (forget) await restart(stub);
  const resumed = await getAgentByName(env.WORKSPACE_AGENT, workspace);
  const reply = await resumed.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "reconnect", id },
  });
  return { stub: resumed, url: connectUrl(reply.text) };
}

const permissionTools: readonly FixtureTool[] = ["add_row", "add_note", "drop_table"].map(
  (name) => ({ name, description: name, inputSchema: { type: "object" } }),
);

/** An admin's Auto, an Always allow grant and an Off, one per fixture tool. */
function setPermissions(stub: DurableObjectStub<WorkspaceAgent>, id: string) {
  return runInDurableObject(stub, (_agent, { storage }) => {
    const store = new McpStore(storage);
    store.setToolAccess(id, "add_row", admin.memberId, "allow");
    store.setToolAccess(id, "add_note", admin.memberId, "always");
    store.setToolAccess(id, "drop_table", admin.memberId, "deny");
  });
}

function reconnects(stub: DurableObjectStub<WorkspaceAgent>, id: string) {
  return runInDurableObject(stub, (_agent, { storage }) =>
    new WorkspaceAudit(storage, { warn: vi.fn() })
      .list(undefined, "settings")
      .flatMap(({ actor, detail }) =>
        detail.kind === "connection" &&
        detail.action === "reconnected" &&
        detail.connection.id === id
          ? [{ actor, reset: detail.reset }]
          : [],
      ),
  );
}

function permissions(stub: DurableObjectStub<WorkspaceAgent>, id: string) {
  return runInDurableObject(stub, (_agent, { storage }) =>
    Object.fromEntries(new McpStore(storage).toolAccess(id)),
  );
}

function pendingResets(stub: DurableObjectStub<WorkspaceAgent>, id: string) {
  return runInDurableObject(stub, (_agent, { storage }) =>
    new McpStore(storage).pendingToolResets(id).sort(),
  );
}

it("resets granted tools after a new sign-in, and keeps them when the saved one still works", async () => {
  const target = "https://accounts.example.test/mcp";
  const team = "T_MCP_OAUTH";
  const pkce = mockOAuthMcp(target, permissionTools);
  const first = await getAgentByName(env.WORKSPACE_AGENT, team);
  const start = await first.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target, private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  const id = connectionId.parse(callback.searchParams.get("state")?.split(".")[1]);
  await setPermissions(first, id);

  expect(await reconnects(first, id)).toEqual([]);

  const same = await reconnectLink(team, id, false);
  expect((await browser(same.url)).status).toBe(200);
  expect(pkce.exchanges).toBe(1);
  expect(await permissions(same.stub, id)).toEqual({
    add_row: "allow",
    add_note: "always",
    drop_table: "deny",
  });
  expect(messages.some(({ text }) => text.includes("ask again"))).toBe(false);
  expect(await reconnects(same.stub, id)).toEqual([]);

  const other = await reconnectLink(team, id, true);
  const approved = approve(await browser(other.url), pkce);
  expect((await browser(approved.href)).status).toBe(200);
  expect(pkce.exchanges).toBe(2);
  expect(await permissions(other.stub, id)).toEqual({ drop_table: "deny" });
  expect(messages.at(-1)?.text).toContain("these tools ask again: `add_note`, `add_row`");
  expect(await reconnects(other.stub, id)).toEqual([
    { actor: admin.memberId, reset: { tools: ["add_note", "add_row"], count: 2 } },
  ]);
  await other.stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("keeps granted tools when the member cancels the new sign-in", async () => {
  const target = "https://cancelled.example.test/mcp";
  const team = "T_MCP_OAUTH";
  const pkce = mockOAuthMcp(target, permissionTools);
  const first = await getAgentByName(env.WORKSPACE_AGENT, team);
  const start = await first.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target, private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  const id = connectionId.parse(callback.searchParams.get("state")?.split(".")[1]);
  await setPermissions(first, id);
  const again = await reconnectLink(team, id, true);
  const refused = approve(await browser(again.url), pkce);
  refused.searchParams.delete("code");
  refused.searchParams.set("error", "access_denied");
  expect((await browser(refused.href)).status).toBe(400);
  expect(await permissions(again.stub, id)).toMatchObject({ add_row: "allow" });
  expect(await pendingResets(again.stub, id)).toEqual([]);
  await again.stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 25_000);

it("names resets after a failed OAuth exchange and skips tools the admin decided on", async () => {
  const target = "https://oauth-retry.example.test/mcp";
  const team = "T_MCP_OAUTH";
  const pkce = mockOAuthMcp(target, [
    ...permissionTools,
    { name: "archive_row", inputSchema: { type: "object" } },
  ]);
  const first = await getAgentByName(env.WORKSPACE_AGENT, team);
  const start = await first.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "connect", target, private: false },
  });
  const callback = approve(await browser(connectUrl(start.text)), pkce);
  expect((await browser(callback.href)).status).toBe(200);
  const id = connectionId.parse(callback.searchParams.get("state")?.split(".")[1]);
  await setPermissions(first, id);
  await first.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "allow", id, tool: "archive_row" },
  });

  const again = await reconnectLink(team, id, true);
  const refused = approve(await browser(again.url), pkce);
  refused.searchParams.set("code", "fixture-invalid-code");
  const failure = await browser(refused.href);
  expect(failure.status).toBe(400);
  expect(await failure.text()).toContain("Reference: authorization:invalid_grant");
  expect(await permissions(again.stub, id)).toEqual({ drop_table: "deny" });
  await again.stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "allow", id, tool: "add_row" },
  });
  await again.stub.mcpCommand({
    actor: admin,
    ...anchor,
    action: { kind: "ask", id, tool: "add_note" },
  });
  expect(await pendingResets(again.stub, id)).toEqual(["archive_row"]);

  const retry = await reconnectLink(team, id, true);
  const approved = approve(await browser(retry.url), pkce);
  expect((await browser(approved.href)).status).toBe(200);
  expect(messages.at(-1)?.text.split("ask again: ").at(1)).toBe("`add_row`, `archive_row`");
  expect(await permissions(retry.stub, id)).toEqual({ drop_table: "deny" });
  expect(await reconnects(retry.stub, id)).toEqual([
    { actor: admin.memberId, reset: { tools: ["add_row"], count: 1 } },
    { actor: admin.memberId, reset: { tools: ["add_note", "add_row", "archive_row"], count: 3 } },
  ]);
  await retry.stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
}, 60_000);

it("accepts a link without a requesting member and leaves it out of the audit", async () => {
  fakeTavily();
  const team = "T_MCP_OLD_LINK";
  const { url, id } = await startTavily(team);
  expect((await submit(url)).status).toBe(200);
  const again = await reconnectLink(team, id, false);
  const cipher = new McpCrypto(env.MCP_TOKEN_ENCRYPTION_KEY);
  const claims = await cipher.verify(tokenOf(again.url));
  if (!claims) throw new Error("Expected signed link");
  expect(claims.requestedBy).toBe(admin.memberId);
  const old = { ...claims };
  delete old.requestedBy;
  const token = await cipher.sign(old);
  expect((await submit(new URL(token, again.url).href)).status).toBe(200);
  expect(await reconnects(again.stub, id)).toEqual([]);
  await again.stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("resets granted tools when a new API key is entered", async () => {
  fakeTavily();
  const { stub, url, id } = await startTavily("T_MCP_NEW_KEY");
  expect((await submit(url)).status).toBe(200);
  await setPermissions(stub, id);
  const again = await reconnectLink("T_MCP_NEW_KEY", id, false);
  expect((await submit(again.url)).status).toBe(200);
  expect(await permissions(again.stub, id)).toEqual({ drop_table: "deny" });
  // The fixture server doesn't offer the granted tools, so none of them is named.
  expect(messages.some(({ text }) => text.includes("ask again"))).toBe(false);
  expect(await reconnects(again.stub, id)).toEqual([{ actor: admin.memberId }]);
  await again.stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
});

it("parses the command that sets what other members may do", () => {
  const parse = (text: string) => parseMcpCommand(makeJob("T_MCP_LEVEL", text, "1").message);
  expect(parse("<@U_CARL> connection c_abcdefgh members read")).toEqual({
    kind: "members",
    id: "c_abcdefgh",
    level: "read",
  });
  expect(parse("connection c_abcdefgh members admin")).toBeUndefined();
});

it("names tools reset by earlier API key attempts once and drops pending resets on disconnect", async () => {
  const team = "T_MCP_KEY_RETRY";
  const extra = Array.from({ length: 21 }, (_, i) => `extra_${String(i).padStart(2, "0")}`);
  mockMcp(
    tavilyUrl,
    ({ headers }) => {
      if (headers.get("authorization") !== `Bearer ${accessToken}`)
        return HttpResponse.json({ message: "Unauthorized" }, { status: 401 });
    },
    [
      ...permissionTools,
      ...extra.map<FixtureTool>((name) => ({ name, inputSchema: { type: "object" } })),
      ...tools,
    ],
  );
  const wrongKey = (url: string) =>
    browser(url, {
      method: "POST",
      headers: { origin: "null", "sec-fetch-site": "same-origin" },
      body: new URLSearchParams({ token: tokenOf(url), key: "wrong-key" }),
    });
  const { stub, url, id } = await startTavily(team);
  expect((await submit(url)).status).toBe(200);
  await setPermissions(stub, id);
  const failed = await reconnectLink(team, id, false);
  expect((await wrongKey(failed.url)).status).toBe(400);
  expect(await permissions(stub, id)).toEqual({ drop_table: "deny" });
  await runInDurableObject(stub, (_agent, { storage }) => {
    const store = new McpStore(storage);
    for (const tool of [...extra, "tavily_search"])
      store.setToolAccess(id, tool, admin.memberId, "allow");
  });

  const retry = await reconnectLink(team, id, false);
  expect((await submit(retry.url)).status).toBe(200);
  const advertised = messages.flatMap(
    ({ text }) => text.split("ask again: ").at(1)?.split(", ") ?? [],
  );
  const named = ["add_note", "add_row", ...extra.slice(0, 18)].map((name) => `\`${name}\``);
  expect(advertised).toEqual([...named, "…"]);
  expect(await reconnects(stub, id)).toEqual([
    { actor: admin.memberId, reset: { tools: extra.slice(0, 20), count: 21 } },
    { actor: admin.memberId, reset: { tools: ["add_note", "add_row"], count: 2 } },
  ]);

  messages.length = 0;
  expect((await submit((await reconnectLink(team, id, false)).url)).status).toBe(200);
  expect(messages.some(({ text }) => text.includes("ask again"))).toBe(false);

  await setPermissions(stub, id);
  expect((await wrongKey((await reconnectLink(team, id, false)).url)).status).toBe(400);
  expect(await pendingResets(stub, id)).toEqual(["add_note", "add_row"]);
  await stub.mcpCommand({ actor: admin, ...anchor, action: { kind: "disconnect", id } });
  expect(await pendingResets(stub, id)).toEqual([]);
});
