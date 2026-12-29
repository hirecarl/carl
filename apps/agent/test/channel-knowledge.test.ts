import { createLogger, memberId, microUsd, orgId, workspaceId } from "@carl/core";
import { SlackChannels, retryAfterMs } from "@carl/slack";
import { FakeLanguageModel, signSlackRequest, slackMention } from "@carl/testing";
import { setupNetwork } from "@msw/cloudflare";
import { getAgentByName } from "agents";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { APICallError } from "ai";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { deliverIdeas, generateIdeas } from "../src/ideas.js";
import worker from "../src/index.js";
import { queueJob, threadAgentName } from "../src/job.js";
import { knowledgeCommand } from "../src/knowledge-commands.js";
import { applyExtraction, forgetFact } from "../src/knowledge-extraction.js";
import { KnowledgeModel } from "../src/knowledge-model.js";
import {
  candidates,
  channelFacts,
  digests,
  knowledgeRecall,
  learnedFacts,
} from "../src/knowledge-query.js";
import { day, extraction, knowledgeAccount } from "../src/knowledge-schema.js";
import type { Extraction } from "../src/knowledge-schema.js";
import { syncKnowledge } from "../src/knowledge-sync.js";
import { WorkspaceKnowledge } from "../src/workspace-knowledge.js";
import type { KnowledgeStore } from "../src/workspace-knowledge.js";

const team = workspaceId.parse("TLEARNING");
const author = memberId.parse("UAUTHOR");
const channel = "CPROJECT";
const bot = "UCARL";
const slackUrl = "https://carl-team.slack.com";
const network = setupNetwork();
const timestamp = (date: number, offset = 0) => (date / 1000 + offset).toFixed(6);

beforeAll(() => {
  network.enable();
});
afterEach(() => {
  vi.restoreAllMocks();
  network.resetHandlers();
});
afterAll(() => {
  network.disable();
});

function publicChannel(id: string, is_member = true) {
  return { id, is_channel: true, is_private: false, is_archived: false, is_member };
}

function modelNotes(ts: string, factText: string, previous: number | null = null): Extraction {
  return {
    entities: [
      {
        key: "atlas",
        existing_id: null,
        name: "Atlas",
        kind: "project",
        aliases: ["Navigation"],
        summary: "Roadmap project",
        slack_user_id: null,
      },
    ],
    facts: [
      {
        subject: "atlas",
        predicate: "delivery",
        object: null,
        text: factText,
        confidence: 0.9,
        valid_from: null,
        supersedes_fact_id: previous,
        evidence_ts: [ts],
      },
    ],
    digest: { text: "Atlas delivery timing changed.", evidence_ts: [ts] },
  };
}

function seed(store: KnowledgeStore, now: number, id: string, label: string, count = 1) {
  store.channel(id, 2, false, now);
  const ts = timestamp(now);
  store.observe(
    id,
    Array.from({ length: count }, (_, i) => ({
      ts: timestamp(now, -i),
      user: author,
      text: `Conversation ${String(i)} about another Atlas delivery date.`,
    })),
    now,
  );
  applyExtraction(
    store,
    {
      channel: id,
      messages: store.batch(id),
      workspaceUrl: slackUrl,
      candidates: candidates(store, "Atlas"),
    },
    modelNotes(ts, label),
    now,
  );
}

async function signed(payload: object) {
  const body = JSON.stringify(payload);
  const headers = await signSlackRequest(
    body,
    "fixture-signing-secret",
    Math.floor(Date.now() / 1000),
  );
  return new Request("https://carl.example.test/slack/events", { method: "POST", body, headers });
}

it.each(["rejects", "times out", "finds no schedule"])(
  "queues knowledge independently when the Slack schedule lookup %s",
  async (outcome) => {
    const lookupGate = new AbortController();
    const check = new Promise<boolean>((resolve) => {
      lookupGate.signal.addEventListener(
        "abort",
        () => {
          resolve(false);
        },
        { once: true },
      );
    });
    const hasActiveSlackSchedule = vi.fn<
      (workspace: string, channelId: string) => Promise<boolean>
    >(() => (outcome === "rejects" ? Promise.reject(new Error("Workspace unavailable")) : check));
    const published: string[] = [];
    const bindings = {
      ...env,
      WORKSPACE_AGENT: new Proxy(env.WORKSPACE_AGENT, {
        get(target, property) {
          if (property === "idFromName") return target.idFromName.bind(target);
          if (property === "get") {
            return () => ({
              __unsafe_ensureInitialized: () => Promise.resolve(),
              hasActiveSlackSchedule,
            });
          }
          throw new Error(`Unexpected namespace property ${String(property)}`);
        },
      }),
      CARL_JOBS: {
        send(body: unknown) {
          const { kind } = queueJob.parse(body);
          published.push(kind);
          if (kind === "knowledge" && outcome === "finds no schedule") lookupGate.abort();
          return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
        },
        sendBatch: vi.fn<Queue["sendBatch"]>(),
      },
    };
    const raw = {
      ...slackMention,
      team_id: team,
      event: {
        type: "message",
        channel,
        channel_type: "channel",
        user: author,
        ts: timestamp(Date.now(), -1),
        text: "We will release Atlas during September.",
      },
    };
    expect((await worker.fetch(await signed(raw), bindings, createExecutionContext())).status).toBe(
      200,
    );
    expect(hasActiveSlackSchedule).toHaveBeenCalledExactlyOnceWith(team, channel);
    expect(published).toEqual(
      outcome === "finds no schedule" ? ["knowledge"] : ["knowledge", "slack_schedule"],
    );
  },
);

it("queues observed Slack messages, backfills, extracts, recalls, handles commands, and wipes on uninstall", async () => {
  const now = Date.now();
  const ts = timestamp(now, -1);
  const methods: string[] = [];
  const posts: string[] = [];
  const modelRequests: string[] = [];
  network.use(
    http.post("https://slack.com/api/:method", async ({ params, request }) => {
      const name = String(params.method);
      methods.push(name);
      switch (name) {
        case "auth.test":
          return HttpResponse.json({ ok: true, team_id: team, user_id: bot, url: slackUrl });
        case "conversations.list":
          return HttpResponse.json({ ok: true, channels: [publicChannel(channel, false)] });
        case "conversations.info":
          return HttpResponse.json({
            ok: true,
            channel: publicChannel(channel, methods.includes("conversations.join")),
          });
        case "conversations.join":
          return HttpResponse.json({ ok: true });
        case "chat.postMessage": {
          const text = (await request.formData()).get("text");
          if (typeof text === "string") posts.push(text);
          return HttpResponse.json({ ok: true, ts });
        }
        case "conversations.history":
          return HttpResponse.json({
            ok: true,
            messages: [{ ts, text: "The team is discussing timing.", user: author }],
          });
        case "users.info":
          return HttpResponse.json({ ok: true, user: { team_id: team, real_name: "Alex" } });
        default:
          return HttpResponse.error();
      }
    }),
    http.post("https://api.anthropic.com/v1/messages", async ({ request }) => {
      modelRequests.push(await request.text());
      return HttpResponse.json({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [
          { type: "text", text: JSON.stringify(modelNotes(ts, "Atlas ships in September.")) },
        ],
        stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 80 },
      });
    }),
    http.all("*", () => HttpResponse.error()),
  );
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, team);
  const published: ReturnType<typeof queueJob.parse>[] = [];
  const bindings = {
    ...env,
    CARL_JOBS: {
      send(body: unknown) {
        published.push(queueJob.parse(body));
        return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
      },
      sendBatch: vi.fn<Queue["sendBatch"]>(),
    },
  };
  const raw = {
    ...slackMention,
    team_id: team,
    event: {
      type: "message",
      channel,
      channel_type: "channel",
      user: author,
      ts,
      text: "We will release Atlas during September.",
    },
  };
  expect((await worker.fetch(await signed(raw), bindings, createExecutionContext())).status).toBe(
    200,
  );
  expect(published.map(({ kind }) => kind)).toEqual(["knowledge"]);
  const batch = createMessageBatch(
    "carl-jobs",
    published.map((body) => ({ id: body.kind, timestamp: now, attempts: 1, body })),
  );
  const queueContext = createExecutionContext();
  await worker.queue(batch, env, queueContext);
  expect((await getQueueResult(batch, queueContext)).explicitAcks).toEqual(["knowledge"]);
  await runInDurableObject(workspace, (_instance, state) => {
    state.storage.sql.exec("UPDATE knowledge_buffer SET received_at = ?", now - 3 * 3_600_000);
  });
  await expect(
    workspace.chooseLearningChannels({ workspaceId: team, setBy: author, channels: [channel] }),
  ).resolves.toBe(true);
  await workspace.tickKnowledge();
  expect(methods).toContain("conversations.join");
  // Carl joins quietly: nothing is posted in the channel he joined.
  expect(posts).toEqual([]);
  expect(methods).toContain("conversations.history");
  expect(modelRequests).toHaveLength(1);
  expect(modelRequests[0]).toContain("Alex");
  expect(modelRequests[0]).toContain(raw.event.text);
  await runInDurableObject(workspace, (_instance, state) => {
    expect(state.storage.sql.exec("SELECT * FROM knowledge_buffer").toArray()).toEqual([]);
    expect(state.storage.sql.exec("SELECT * FROM knowledge_entity").toArray()).toHaveLength(1);
    expect(state.storage.sql.exec("SELECT * FROM knowledge_evidence").toArray()).toHaveLength(1);
  });

  const scope = { workspaceId: team, orgId: undefined, channelId: channel };
  const execute = (action: Parameters<typeof workspace.knowledgeCommand>[2]) =>
    workspace.knowledgeCommand(scope, author, action);
  const inbound = {
    workspaceId: team,
    userId: author,
    channelId: channel,
    eventId: "EvCOMMAND",
    messageTs: ts,
    threadTs: ts,
    trigger: "mention" as const,
  };
  const learned = await workspace.recallKnowledge(scope, "What is the Atlas delivery?", author);
  expect(learned.join("\n")).toContain(`${slackUrl}/archives/${channel}/p${ts.replace(".", "")}`);
  const list = await workspace.knowledgeCommand(scope, author, { kind: "list" });
  expect(list.kind).toBe("list");
  const id = list.kind === "list" ? list.facts[0]?.id : undefined;
  expect(id).toBeTypeOf("number");
  const thread = await getAgentByName(env.THREAD_AGENT, threadAgentName(inbound));
  await thread.run({
    kind: "message",
    eventId: inbound.eventId,
    retryNum: 0,
    message: { ...inbound, text: "<@UCARL> knowledge" },
  });
  expect(posts).toEqual(
    expect.arrayContaining([expect.stringContaining("Atlas ships in September.")]),
  );
  expect(modelRequests).toHaveLength(1);
  await expect(
    knowledgeCommand({ ...inbound, text: "<@UCARL> ideas off" }, execute),
  ).resolves.toContain("Ideas are off");
  await expect(
    knowledgeCommand({ ...inbound, text: `<@UCARL> forget ${String(id)}` }, execute),
  ).resolves.toContain("I forgot fact");
  await expect(workspace.recallKnowledge(scope, "Atlas", author)).resolves.toEqual([]);

  const uninstall = createExecutionContext();
  expect(
    (
      await worker.fetch(
        await signed({
          ...raw,
          event_time: Math.floor(Date.now() / 1000),
          event: { type: "app_uninstalled" },
        }),
        env,
        uninstall,
      )
    ).status,
  ).toBe(200);
  await waitOnExecutionContext(uninstall);
  await workspace.startKnowledge(team);
  await runInDurableObject(workspace, (_instance, state) => {
    for (const table of [
      "install",
      "cursor",
      "activity",
      "buffer",
      "fact",
      "entity",
      "digest",
      "evidence",
      "mute",
      "idea",
      "fts",
      "choice",
    ]) {
      expect(state.storage.sql.exec(`SELECT * FROM knowledge_${table}`).toArray()).toEqual([]);
    }
  });
});

it("applies structured extraction once, supersedes prior facts, and scopes recall to the org and workspace", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TGRAPH"));
  const other = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TOTHERGRAPH"));
  const org = orgId.parse("org-a");
  await runInDurableObject(workspace, async (_instance, state) => {
    const db = new WorkspaceKnowledge(state.storage);
    const store = db.forAccount(knowledgeAccount(org));
    const now = Date.now();
    seed(store, now - 5_000, channel, "Atlas ships in July.");
    const previous = channelFacts(store, channel)[0]?.id;
    expect(previous).toBeDefined();
    const ts = timestamp(now);
    store.observe(channel, [{ ts, user: author, text: "We moved the release to August." }], now);
    expect(store.due(now + 2 * 3_600_000)).toEqual([channel]);
    const prior = candidates(store, "Navigation");
    expect(prior.facts).toHaveLength(1);
    const reserve = vi.fn().mockResolvedValue({ kind: "reserved" });
    const close = vi.fn().mockResolvedValue(undefined);
    const output = modelNotes(ts, "Atlas ships in August.", previous);
    const fake = new FakeLanguageModel({
      doGenerate: {
        content: [{ type: "text", text: JSON.stringify(output) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 15, text: 15, reasoning: undefined },
        },
        warnings: [],
      },
    });
    const model = new KnowledgeModel({
      storage: state.storage,
      billing: { reserve, close },
      logger: createLogger(vi.fn()),
      workspaceId: team,
      spec: { provider: "anthropic", id: "claude-haiku-5-5" },
      models: { resolve: (_team, spec) => Promise.resolve({ spec, model: fake }) },
    });
    const run = () =>
      model.run({
        batch: "atlas-batch",
        org,
        member: author,
        instructions: "Learn facts",
        prompt: "Atlas",
        schema: extraction,
        apply: (value) => {
          applyExtraction(
            store,
            { channel, messages: store.batch(channel), workspaceUrl: slackUrl, candidates: prior },
            value,
            now,
          );
        },
      });
    await expect(run()).resolves.toBe(true);
    expect(close).toHaveBeenCalledWith(expect.any(String), org, microUsd(10));
    expect(store.batch(channel)).toEqual([]);
    expect(
      store.sql
        .exec("SELECT invalid_at FROM knowledge_fact WHERE id = ?", previous ?? 0)
        .toArray()[0]?.invalid_at,
    ).toBe(now);
    expect(channelFacts(store, channel).map(({ text }) => text)).toEqual([
      "Atlas ships in August.",
    ]);
    expect(knowledgeRecall(store, "COTHER", "Navigation").join("\n")).toContain(
      "Atlas ships in August.",
    );
    expect(digests(store, { channel })).toHaveLength(1);
    expect(knowledgeRecall(db.forAccount("hosted:org-b"), channel, "Atlas")).toEqual([]);

    reserve.mockResolvedValueOnce({ kind: "insufficient_funds" });
    await expect(run()).resolves.toBe(false);
    expect(fake.doGenerateCalls).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(reserve.mock.calls[0]?.[0]).toMatchObject({
      taskId: `knowledge:${team}:${org}:atlas-batch`,
    });
    expect(reserve.mock.calls[1]?.[0]).toEqual(reserve.mock.calls[0]?.[0]);
  });
  await runInDurableObject(other, (_instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount(knowledgeAccount(org));
    expect(knowledgeRecall(store, channel, "Atlas")).toEqual([]);
  });
});

it("browses and searches only current facts with readable evidence in the account", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TLEARNED"));
  await runInDurableObject(workspace, (_instance, state) => {
    const db = new WorkspaceKnowledge(state.storage);
    const store = db.forAccount("hosted:learned");
    const now = Date.now();
    const add = (id: string, text: string, at: number) => {
      seed(store, at, id, text);
      const fact = channelFacts(store, id)[0];
      if (!fact) throw new Error("Expected a learned fact");
      return fact.id;
    };
    const older = add(channel, "Beacon is on the roadmap.", now - 1_000);
    const newer = add("CRELEASE", "Atlas releases Friday.", now);
    const forgotten = add("CFORGET", "Atlas was postponed.", now + 1_000);
    const invalid = add("CINVALID", "Atlas has an older deadline.", now + 2_000);
    add("CUNREAD", "Atlas has a restricted source.", now + 3_000);
    seed(db.forAccount("hosted:elsewhere"), now + 4_000, channel, "Atlas in another org.");
    expect(forgetFact(store, forgotten, now)).toBe(true);
    // Leave stale index entries to exercise both fact filters independently of FTS cleanup.
    store.sql.exec("UPDATE knowledge_fact SET invalid_at = NULL WHERE id = ?", forgotten);
    store.sql.exec("UPDATE knowledge_fact SET invalid_at = ? WHERE id = ?", now, invalid);
    store.sql.exec(
      "INSERT INTO knowledge_fts (rowid, text, account) VALUES (?, ?, ?)",
      forgotten,
      "Atlas was postponed.",
      store.account,
    );
    store.restrict("CUNREAD", now);
    store.sql.exec(
      `INSERT INTO knowledge_evidence (account, fact_id, channel, ts, permalink)
      VALUES (?, ?, 'CUNREAD', '0', 'https://carl-team.slack.com/archives/CUNREAD/p0')`,
      store.account,
      newer,
    );

    expect(learnedFacts(store, "").facts.map(({ id }) => id)).toEqual([newer, older]);
    expect(learnedFacts(store, "AtL")).toEqual({
      facts: [
        {
          id: newer,
          text: "Atlas releases Friday.",
          channel: "CRELEASE",
          permalink: `${slackUrl}/archives/CRELEASE/p${timestamp(now).replace(".", "")}`,
          observed_at: now,
        },
      ],
      more: false,
    });
    expect(learnedFacts(store, '"Beacon" road').facts.map(({ id }) => id)).toEqual([older]);
    for (const query of ["...?!", '"*)', 'Atlas" OR "Beacon', "Atlas roadmap"])
      expect(learnedFacts(store, query)).toEqual({ facts: [], more: false });
    const unicode = add("CUNICODE", "Café Ａｔｌａｓ opens Friday.", now);
    expect(learnedFacts(store, "cafe Ａｔｌ").facts.map(({ id }) => id)).toEqual([unicode]);
  });
});

it("limits learned facts and reports when more results match", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TLEARNEDLIMIT"));
  await runInDurableObject(workspace, (_instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount("selfhost");
    const now = Date.now();
    for (let i = 0; i < 51; i++) seed(store, now + i * 1_000, channel, `Atlas note ${String(i)}.`);
    for (const query of ["", "Atla"]) {
      const { facts, more } = learnedFacts(store, query);
      expect(more).toBe(true);
      expect(facts).toHaveLength(50);
      expect(facts[0]?.text).toBe("Atlas note 50.");
      expect(facts.at(-1)?.text).toBe("Atlas note 1.");
    }
  });
});

it("bounds permalink-bearing recall even when many long facts match", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TBUDGET"));
  await runInDurableObject(workspace, (_instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount("selfhost");
    const now = Date.now();
    for (let i = 0; i < 22; i++) {
      seed(store, now - i * 1_000, channel, `Atlas ${String(i)} ${"🦉".repeat(75)}`.slice(0, 195));
    }
    const recalled = knowledgeRecall(store, channel, "Atlas");
    expect(recalled.length).toBeGreaterThan(1);
    expect(recalled.length).toBeLessThan(22);
    expect(new TextEncoder().encode(JSON.stringify(recalled)).length).toBeLessThan(1_500);
    expect(
      recalled.every((line) =>
        /https:\/\/carl-team\.slack\.com\/archives\/CPROJECT\/p\d+$/.test(line),
      ),
    ).toBe(true);
  });
});

it("honors history Retry-After and paginates newest-first without retaining duplicate text", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TBACKFILL"));
  const now = Date.now();
  const ts = timestamp(now, -3);
  const latest: (string | null)[] = [];
  network.use(
    http.post("https://slack.com/api/:method", async ({ params, request }) => {
      if (params.method === "conversations.list")
        return HttpResponse.json({ ok: true, channels: [publicChannel(channel)] });
      if (params.method === "conversations.info")
        return HttpResponse.json({ ok: true, channel: publicChannel(channel) });
      const body = await request.formData();
      expect(body.get("limit")).toBe("15");
      const cursor = body.get("latest");
      latest.push(typeof cursor === "string" ? cursor : null);
      if (latest.length === 1)
        return HttpResponse.json({}, { status: 429, headers: { "Retry-After": "123" } });
      return HttpResponse.json({
        ok: true,
        has_more: latest.length === 2,
        messages: [
          {
            ts: latest.length === 2 ? ts : timestamp(now, -4),
            user: author,
            text: "History payload",
          },
        ],
      });
    }),
  );
  await runInDurableObject(workspace, async (_instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount("selfhost");
    store.start("install", now);
    const client = new SlackChannels("fixture");
    const tick = () =>
      syncKnowledge(store, client, { calls: 1, page: 15, days: 30 }, () => true, now);
    const error = await tick().catch((cause: unknown) => cause);
    const wait = retryAfterMs(error);
    expect(wait).toBe(123_000);
    store.pause(now + (wait ?? 0));
    expect(store.current()?.retry_after).toBe(now + 123_000);
    await tick();
    expect(latest).toEqual([null]);
    store.historyAfter(0);
    await tick();
    expect(store.backfillDone()).toBe(false);
    store.historyAfter(0);
    await tick();
    expect(latest).toEqual([null, null, ts]);
    expect(store.backfillDone()).toBe(true);
  });
});

it("sends first ideas once and enforces weekday, channel, workspace and mute limits", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TIDEAS"));
  const monday = Date.parse("2026-12-07T09:01:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(monday);
  const posted: string[] = [];
  network.use(
    http.post("https://slack.com/api/:method", async ({ params, request }) => {
      const body = await request.formData();
      const id = body.get("channel");
      if (params.method !== "conversations.open" && typeof id !== "string")
        throw new Error("Expected channel ID");
      if (params.method === "conversations.info")
        return HttpResponse.json({
          ok: true,
          channel: publicChannel(typeof id === "string" ? id : ""),
        });
      if (params.method === "conversations.open")
        return HttpResponse.json({ ok: true, channel: { id: "DADMIN" } });
      expect(body.get("thread_ts")).toBeNull();
      if (typeof id === "string") posted.push(id);
      return HttpResponse.json({ ok: true });
    }),
  );
  await runInDurableObject(workspace, async (instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount("selfhost");
    store.start("install", monday - 2 * day);
    const names = ["CPROJECT", "CSECOND", "CTHIRD", "CMUTED"];
    const ids = names.map((name) => {
      seed(store, monday, name, `Atlas uses route ${name}.`, 20);
      return channelFacts(store, name)[0]?.id ?? 0;
    });
    const rounds: string[] = [];
    const generate: Parameters<typeof generateIdeas>[3] = (batch, _prompt, apply) => {
      rounds.push(batch);
      apply({
        ideas:
          batch === "first"
            ? [
                {
                  text: "Audit the launch checklist.",
                  usefulness: 0.9,
                  source_ids: [ids[0] ?? 0],
                  channel_id: null,
                },
                {
                  text: "Draft an escalation rota.",
                  usefulness: 0.9,
                  source_ids: [ids[0] ?? 0],
                  channel_id: null,
                },
                {
                  text: "Outline a partner update.",
                  usefulness: 0.9,
                  source_ids: [ids[0] ?? 0],
                  channel_id: null,
                },
              ]
            : [],
      });
      return Promise.resolve(true);
    };
    await generateIdeas(store, author, monday - day, generate);
    await generateIdeas(store, author, monday - day, generate);
    const client = new SlackChannels("fixture");
    const send = () =>
      deliverIdeas(
        store,
        client,
        () => true,
        () => Promise.resolve(true),
        Date.now(),
      );
    await send();
    await send();
    expect(posted).toEqual(["DADMIN"]);
    expect(rounds.filter((batch) => batch === "first")).toHaveLength(1);

    for (const [slot, name] of ["CPROJECT", ...names].entries()) {
      const fact = channelFacts(store, name)[0];
      expect(fact).toBeDefined();
      const hints = JSON.stringify([{ id: fact?.id, permalink: fact?.permalink, channel: name }]);
      store.sql.exec(
        `INSERT INTO knowledge_idea VALUES (?, 'test-week', ?, 'Suggest a task', ?, 'channel', ?, 'pending', ?, NULL)`,
        store.account,
        slot,
        hints,
        name,
        monday,
      );
    }
    await instance.knowledgeCommand(
      { workspaceId: workspaceId.parse("TIDEAS"), channelId: "CMUTED" },
      author,
      { kind: "mute", muted: true },
    );
    clock.mockReturnValue(monday + 5 * day);
    await send();
    clock.mockReturnValue(monday + 9 * 3_600_000);
    await send();
    expect(posted).toEqual(["DADMIN"]);
    clock.mockReturnValue(monday);
    await send();
    await send();
    expect(posted).toEqual(["DADMIN", "CPROJECT", "CSECOND"]);
    expect(
      store.sql.exec("SELECT status FROM knowledge_idea WHERE destination = 'CMUTED'").toArray()[0]
        ?.status,
    ).toBe("muted");
  });
});

it("skips weekly ideas until Monday at 09:00 UTC and filters recent duplicates and low-rated posts", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TWEEKLYIDEAS"));
  const monday = Date.parse("2026-12-07T09:00:00Z");
  await runInDurableObject(workspace, async (_instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount("selfhost");
    store.start("install", monday - 4 * day);
    seed(store, monday - day, channel, "Atlas needs a new launch plan.", 20);
    const id = channelFacts(store, channel)[0]?.id ?? 0;
    const build = (text: string, usefulness: number) => ({
      text,
      usefulness,
      source_ids: [id],
      channel_id: channel,
    });
    const generate = vi
      .fn<Parameters<typeof generateIdeas>[3]>()
      .mockImplementation((batch, _prompt, apply) => {
        apply({
          ideas:
            batch === "first"
              ? [
                  build("Audit the launch checklist.", 0.9),
                  build("Draft an escalation rota.", 0.9),
                  build("Outline a partner update.", 0.9),
                ]
              : [
                  build("Audit the launch checklist.", 0.99),
                  build("Draft an incident escalation report.", 0.79),
                  build("Summarize the proposed customer rollout.", 0.95),
                ],
        });
        return Promise.resolve(true);
      });
    await generateIdeas(store, author, monday - day, generate);
    await generateIdeas(store, author, monday - 1, generate);
    expect(generate).toHaveBeenCalledOnce();
    await generateIdeas(store, author, monday, generate);
    await generateIdeas(store, author, monday + 1, generate);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      store.sql.exec("SELECT text FROM knowledge_idea WHERE audience = 'channel'").toArray(),
    ).toEqual([{ text: "Summarize the proposed customer rollout." }]);
    expect(
      store.sql
        .exec("SELECT text FROM knowledge_idea WHERE audience = 'dm' AND batch LIKE 'week:%'")
        .toArray(),
    ).toEqual([
      { text: "Draft an incident escalation report." },
      { text: "Summarize the proposed customer rollout." },
    ]);
  });
});

it("keeps the later-dated fact current when backfill extracts an older conflicting fact", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TBACKFILL"));
  await runInDurableObject(workspace, (_instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount(knowledgeAccount(undefined));
    const now = Date.now();
    seed(store, now, channel, "Atlas ships in August.");
    const newer = channelFacts(store, channel)[0]?.id ?? null;
    expect(newer).not.toBeNull();

    const older = timestamp(now - 30 * day);
    store.observe(
      channel,
      [{ ts: older, user: author, text: "Heads up, we are targeting the summer for the launch." }],
      now,
    );
    applyExtraction(
      store,
      {
        channel,
        messages: store.batch(channel),
        workspaceUrl: slackUrl,
        candidates: candidates(store, "Atlas"),
      },
      modelNotes(older, "Atlas ships in July.", newer),
      now,
    );

    expect(channelFacts(store, channel).map(({ text }) => text)).toEqual([
      "Atlas ships in August.",
    ]);
    expect(knowledgeRecall(store, channel, "Atlas July").join("\n")).not.toContain("July");
    expect(
      store.sql
        .exec("SELECT superseded_by FROM knowledge_fact WHERE text = ?", "Atlas ships in July.")
        .toArray()[0]?.superseded_by,
    ).toBe(newer);
  });
});

it("charges a completed model call even when its output cannot be applied", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TAPPLYFAIL"));
  const org = orgId.parse("org-apply");
  await runInDurableObject(workspace, async (_instance, state) => {
    const reserve = vi.fn().mockResolvedValue({ kind: "reserved" });
    const close = vi.fn().mockResolvedValue(undefined);
    const fake = new FakeLanguageModel({
      doGenerate: {
        content: [{ type: "text", text: JSON.stringify(modelNotes("1.000000", "Atlas ships.")) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 15, text: 15, reasoning: undefined },
        },
        warnings: [],
      },
    });
    const model = new KnowledgeModel({
      storage: state.storage,
      billing: { reserve, close },
      logger: createLogger(vi.fn()),
      workspaceId: team,
      spec: { provider: "anthropic", id: "claude-haiku-5-5" },
      models: { resolve: (_team, spec) => Promise.resolve({ spec, model: fake }) },
    });
    const result = await model.run({
      batch: "apply-fails",
      org,
      member: author,
      instructions: "Learn facts",
      prompt: "Atlas",
      schema: extraction,
      apply: () => {
        throw new Error("rejected output");
      },
    });
    expect(result).toBe(false);
    expect(close).toHaveBeenCalledWith(expect.any(String), org, microUsd(10));
  });
});

it("joins only the channels an admin chose, never posts there, and stays out after removal", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TCHOICE"));
  await runInDurableObject(workspace, async (_instance, state) => {
    const store = new WorkspaceKnowledge(state.storage).forAccount("selfhost");
    const start = Date.now();
    store.start("choice-generation", start);
    store.choose(["CCHOSEN"], author, start);
    const members = new Set(["CINVITED"]);
    const joins: string[] = [];
    const posts: string[] = [];
    const client = {
      list: () =>
        Promise.resolve({
          channels: ["CCHOSEN", "COTHER", "CINVITED"].map((id) =>
            publicChannel(id, members.has(id)),
          ),
          cursor: "",
        }),
      info: (id: string) => Promise.resolve(publicChannel(id, members.has(id))),
      join: (id: string) => {
        joins.push(id);
        members.add(id);
        return Promise.resolve();
      },
      post: (id: string) => {
        posts.push(id);
        return Promise.resolve();
      },
      history: () => Promise.resolve({ messages: [], more: false, oldestTs: undefined }),
    } as unknown as SlackChannels;
    const sync = async (now: number) => {
      for (let i = 0; i < 5; i++) {
        store.historyAfter(0);
        await syncKnowledge(store, client, { calls: 60_000, page: 15, days: 30 }, () => true, now);
      }
    };
    const learned = () =>
      store.sql
        .exec("SELECT channel FROM knowledge_cursor WHERE state = 2 ORDER BY channel")
        .toArray()
        .map((row) => row.channel);

    await sync(start);
    expect(joins).toEqual(["CCHOSEN"]);
    expect(learned()).toEqual(["CCHOSEN", "CINVITED"]);
    expect(store.chosen()).toEqual(["CCHOSEN"]);

    // A channel Slack reports later is not joined unless chosen.
    store.signal("COTHER", start, true);
    await sync(start);
    expect(joins).toEqual(["CCHOSEN"]);

    // Someone removed Carl. The next scan does not join again.
    members.delete("CCHOSEN");
    await sync(start + 2 * day);
    expect(joins).toEqual(["CCHOSEN"]);
    expect(learned()).toEqual(["CINVITED"]);

    // Choosing it again does.
    store.choose([], author, start);
    store.choose(["CCHOSEN"], author, start);
    await sync(start + 2 * day);
    expect(joins).toEqual(["CCHOSEN", "CCHOSEN"]);
    expect(posts).toEqual([]);
  });
});

it("learns on the workspace's own key, billed as an own-key hold, and waits when it has no key", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TOWNKEYLEARN"));
  const org = orgId.parse("org-own");
  await runInDurableObject(workspace, async (_instance, state) => {
    const reserve = vi.fn().mockResolvedValue({ kind: "reserved" });
    const close = vi.fn().mockResolvedValue(undefined);
    const fake = (label: string) =>
      new FakeLanguageModel({
        doGenerate: {
          content: [{ type: "text", text: JSON.stringify(modelNotes("1.000000", label)) }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 15, text: 15, reasoning: undefined },
          },
          warnings: [],
        },
      });
    const carls = fake("carl");
    const theirs = fake("theirs");
    let own: Awaited<
      ReturnType<NonNullable<ConstructorParameters<typeof KnowledgeModel>[0]["ownKey"]>>
    > = {
      spec: { provider: "anthropic", id: "claude-haiku-5-5" },
      models: { resolve: (_team, spec) => Promise.resolve({ spec, model: theirs }) },
    };
    const model = new KnowledgeModel({
      storage: state.storage,
      billing: { reserve, close },
      logger: createLogger(vi.fn()),
      workspaceId: team,
      spec: { provider: "anthropic", id: "claude-haiku-5-5" },
      models: { resolve: (_team, spec) => Promise.resolve({ spec, model: carls }) },
      ownKey: () => Promise.resolve(own),
    });
    const run = () =>
      model.run({
        batch: "own-batch",
        org,
        member: author,
        instructions: "Learn facts",
        prompt: "Atlas",
        schema: extraction,
        apply: () => undefined,
      });
    await expect(run()).resolves.toBe(true);
    // Their key ran it, and the hold says so, so Carl's credits pay nothing.
    expect(theirs.doGenerateCalls).toHaveLength(1);
    expect(carls.doGenerateCalls).toHaveLength(0);
    expect(reserve.mock.calls[0]?.[3]).toBe(true);
    // On its own key with no key saved: nothing runs, nothing is reserved.
    own = "no_key";
    await expect(run()).resolves.toBe(false);
    expect(reserve).toHaveBeenCalledTimes(1);
    // On Carl's credits: Carl's key, and a charged hold.
    own = undefined;
    await expect(run()).resolves.toBe(true);
    expect(carls.doGenerateCalls).toHaveLength(1);
    expect(reserve.mock.calls[1]?.[3]).toBe(false);
  });
});

it("skips learning while Carl is paused and hands a busy provider back to the tick", async () => {
  const workspace = await getAgentByName(env.WORKSPACE_AGENT, workspaceId.parse("TBUSYLEARN"));
  const org = orgId.parse("org-busy");
  await runInDurableObject(workspace, async (_instance, state) => {
    const reserve = vi.fn().mockResolvedValue({ kind: "reserved" });
    const close = vi.fn().mockResolvedValue(undefined);
    const busy = new APICallError({
      message: "Too Many Requests",
      url: "https://provider.test/v1",
      requestBodyValues: {},
      statusCode: 429,
      isRetryable: true,
    });
    const fake = new FakeLanguageModel({ doGenerate: () => Promise.reject(busy) });
    let paused = true;
    const model = new KnowledgeModel({
      storage: state.storage,
      billing: { reserve, close },
      logger: createLogger(vi.fn()),
      workspaceId: team,
      paused: () => paused,
      spec: { provider: "anthropic", id: "claude-haiku-5-5" },
      models: { resolve: (_team, spec) => Promise.resolve({ spec, model: fake }) },
    });
    const run = () =>
      model.run({
        batch: "busy-batch",
        org,
        member: author,
        instructions: "Learn facts",
        prompt: "Atlas",
        schema: extraction,
        apply: () => undefined,
      });
    await expect(run()).resolves.toBe(false);
    expect(reserve).not.toHaveBeenCalled();
    expect(fake.doGenerateCalls).toHaveLength(0);

    paused = false;
    // One try only: learning never retries against members' tasks. The hold is released.
    await expect(run()).rejects.toBe(busy);
    expect(fake.doGenerateCalls).toHaveLength(1);
    expect(close).toHaveBeenCalledExactlyOnceWith(expect.any(String), org, undefined);
  });
});
