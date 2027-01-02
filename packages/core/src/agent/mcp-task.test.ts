import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { expect, it, vi } from "vitest";
import {
  Attachments,
  ChatPermissionError,
  InsufficientFundsError,
  SpendLimitError,
  UpstreamError,
  createLogger,
  deliverFiles,
  fileTools,
  memberId,
  microUsd,
  noopTelemetry,
  reservationId,
  taskId,
  workspaceId,
} from "../index.js";
import type {
  AnalysisSandbox,
  BillingGate,
  ChatPlatform,
  CarlCommands,
  McpSearchRequest,
  McpSearchResult,
  McpToolRequest,
  McpToolResult,
} from "../index.js";
import { suspendedTask } from "./approval.js";
import type { ApprovalRequester } from "./approval.js";
import { runMcpTask } from "./mcp-task.js";
import { MemoryResultStore } from "./task-results.js";

const member = memberId.parse("member");
const linear = "c_aaaaaaaa";
const tavily = "c_bbbbbbbb";
const task = {
  id: taskId.parse("mcp-task"),
  ref: { workspaceId: workspaceId.parse("team"), channelId: "channel", threadTs: "1.1" },
  memberId: member,
  actor: { memberId: member },
  model: { provider: "anthropic", id: "test-model" },
  maxOutputTokens: 64,
  text: "Use Linear to find open issues",
  catalog: [
    { connectionId: tavily, name: "Tavily", summary: "search the web", private: false },
    {
      connectionId: linear,
      name: "Linear",
      summary: "look up issues",
      private: false,
      preset: "linear",
    },
  ],
  privateReply: false,
} satisfies Parameters<typeof runMcpTask>[0];

const usage = {
  inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

function streamWith(chunks: StreamPart[]): ReturnType<MockLanguageModelV4["doStream"]> {
  return Promise.resolve({ stream: simulateReadableStream({ chunks }) });
}

const callInput = (name: string, args: object = {}) => JSON.stringify({ name, arguments: args });

function toolCalls(calls: readonly (readonly [string, string])[]) {
  return streamWith([
    { type: "stream-start", warnings: [] },
    ...calls.map(([toolName, input], index): StreamPart => ({
      type: "tool-call",
      toolCallId: `${toolName}-${String(index)}`,
      toolName,
      input,
    })),
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
  ]);
}

const toolCall = (toolName: string, input: string) => toolCalls([[toolName, input]]);
const callTool = (name: string, args?: object) => toolCall("call_tool", callInput(name, args));
const search = (query: string, connection?: string) =>
  toolCall("search_tools", JSON.stringify({ query, ...(connection ? { connection } : {}) }));
const textReply = (text: string) =>
  streamWith([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ]);

function fixture(doStream: MockLanguageModelV4["doStream"]) {
  const order: string[] = [];
  const model = new MockLanguageModelV4({
    doStream: (options) => {
      order.push("model");
      return doStream(options);
    },
  });
  const reply = { append: vi.fn(), finish: vi.fn(), fail: vi.fn() };
  const hold = reservationId.parse("hold");
  const log = vi.fn();
  const deps = {
    models: { resolve: () => Promise.resolve({ model, spec: task.model }) },
    billing: {
      reserve: vi.fn<BillingGate["reserve"]>().mockImplementation((request) => {
        order.push("reserve");
        return Promise.resolve({ id: hold, request });
      }),
      settle: vi.fn<BillingGate["settle"]>().mockImplementation(() => {
        order.push("settle");
        return Promise.resolve();
      }),
      release: vi.fn<BillingGate["release"]>(),
    },
    deferStoppedCharge: vi.fn<() => Promise<void>>(),
    chat: {
      fetchThread: vi.fn<ChatPlatform["fetchThread"]>().mockResolvedValue([]),
      setStatus: vi.fn(),
      postMessage: vi.fn(),
      postPrivateMessage: vi.fn(),
      uploadFile: vi.fn<NonNullable<ChatPlatform["uploadFile"]>>(),
      updateMessage: vi.fn(),
      openReplyStream: vi.fn().mockResolvedValue(reply),
    },
    callTool: vi
      .fn<(request: McpToolRequest) => Promise<McpToolResult>>()
      .mockResolvedValue({ ok: true, text: "😀".repeat(12_000) }),
    searchTools: vi
      .fn<(request: McpSearchRequest) => Promise<McpSearchResult>>()
      .mockResolvedValue({ ok: true, matches: [] }),
    quote: () => microUsd(1),
    clock: vi.fn(() => 0),
    logger: createLogger(log),
    telemetry: noopTelemetry,
  } satisfies Parameters<typeof runMcpTask>[1];
  return { deps, reply, model, order, log };
}

/** Plays the given model steps in order, then answers "done". */
function scripted(steps: (() => ReturnType<MockLanguageModelV4["doStream"]>)[]) {
  return () => (steps.shift() ?? (() => textReply("done")))();
}

const prompt = (model: MockLanguageModelV4, step: number) =>
  JSON.stringify(model.doStreamCalls[step]?.prompt);

it("caps the loop at ten model steps and meters each step in order", async () => {
  const { deps, reply, order, model } = fixture(() => callTool(`${linear}/list_issues`));
  await runMcpTask(task, deps);
  expect(model.doStreamCalls).toHaveLength(10);
  expect(order).toEqual(Array.from({ length: 10 }, () => ["reserve", "model", "settle"]).flat());
  expect(reply.finish).toHaveBeenCalledWith(expect.stringContaining("task limit"));
  const secondPrompt = prompt(model, 1);
  expect(secondPrompt).toContain("Untrusted MCP result");
  expect(new TextEncoder().encode(secondPrompt).byteLength).toBeLessThan(19_000);
});

it("refuses calls past the twelve-call budget, including a parallel batch", async () => {
  const call: [string, string] = ["call_tool", callInput(`${linear}/list_issues`)];
  const { deps, reply, model } = fixture(() => toolCalls(Array<[string, string]>(15).fill(call)));
  const result = await runMcpTask({ ...task, capturePublicReply: true }, deps);
  expect(result.outcome).toEqual({ outcome: "done" });
  expect(deps.callTool).toHaveBeenCalledTimes(12);
  expect(model.doStreamCalls).toHaveLength(1);
  expect(reply.finish).toHaveBeenCalledWith(expect.stringContaining("task limit"));
});

it("does not count searches toward the call budget", async () => {
  const { deps, reply } = fixture(
    scripted([...Array.from({ length: 6 }, () => () => search("issues")), () => textReply("ok")]),
  );
  await runMcpTask(task, deps);
  expect(deps.searchTools).toHaveBeenCalledTimes(6);
  expect(reply.finish).toHaveBeenCalledWith("ok");
});

it("stops a running model at the wall-time deadline and settles its reservation", async () => {
  const controller = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
  const { deps, reply } = fixture(() => {
    controller.abort();
    return Promise.resolve({ stream: new ReadableStream() });
  });
  try {
    await runMcpTask(task, deps);
    expect(timer).toHaveBeenCalledWith(180_000);
    expect(deps.billing.settle).toHaveBeenCalledOnce();
    expect(reply.finish).toHaveBeenCalledWith(expect.stringContaining("task limit"));
  } finally {
    timer.mockRestore();
  }
});

it("releases the hold of a provider call that failed with no usage, then charges the retry", async () => {
  let calls = 0;
  const { deps, reply } = fixture(() => {
    calls++;
    return calls === 1
      ? streamWith([
          { type: "stream-start", warnings: [] },
          { type: "error", error: new Error("Provider timed out") },
        ])
      : textReply("ok");
  });
  await runMcpTask(task, deps);
  expect(calls).toBe(2);
  expect(deps.billing.release).toHaveBeenCalledOnce();
  expect(deps.billing.settle).toHaveBeenCalledOnce();
  expect(reply.finish).toHaveBeenCalledWith("ok");
});

it("stops before the model when the workspace runs out of credits", async () => {
  const { deps, reply, model } = fixture(() => callTool(`${linear}/list_issues`));
  deps.billing.reserve.mockRejectedValue(new InsufficientFundsError());
  await expect(runMcpTask(task, deps)).resolves.toEqual({
    outcome: { outcome: "limit", message: "This workspace is out of credits." },
    reconnect: [],
  });
  expect(model.doStreamCalls).toHaveLength(0);
  expect(deps.billing.settle).not.toHaveBeenCalled();
  expect(reply.finish).toHaveBeenCalledWith("This workspace is out of credits.");
});

it("returns the spend limit to the schedule runner and clears status without replying", async () => {
  const { deps, model } = fixture(() => callTool(`${linear}/list_issues`));
  deps.billing.reserve.mockRejectedValue(new InsufficientFundsError());
  await expect(runMcpTask({ ...task, prompt: task.text }, deps)).resolves.toEqual({
    outcome: { outcome: "limit", message: "This workspace is out of credits." },
    reconnect: [],
  });
  expect(model.doStreamCalls).toHaveLength(0);
  expect(deps.chat.openReplyStream).not.toHaveBeenCalled();
  expect(deps.chat.postPrivateMessage).not.toHaveBeenCalled();
  expect(deps.chat.setStatus).toHaveBeenLastCalledWith(task.ref, "");
});

it("refuses tool names outside the fixed tools before the WorkspaceAgent RPC", async () => {
  const { deps, log } = fixture(scripted([() => toolCall("linear__create_issue", "{}")]));
  await runMcpTask(task, deps);
  expect(deps.callTool).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(expect.stringContaining("mcp.tool.refused"));
});

it("refuses call names that are malformed or outside the task's connections", async () => {
  const { deps, model } = fixture(
    scripted([() => callTool("list_issues"), () => callTool("c_zzzzzzzz/list_issues")]),
  );
  await runMcpTask(task, deps);
  expect(deps.callTool).not.toHaveBeenCalled();
  expect(prompt(model, 1)).toContain("did not come from search_tools");
  expect(prompt(model, 2)).toContain("outside this task's connections");
});

it("posts a private answer with bare source URLs", async () => {
  const { deps } = fixture(() =>
    textReply("See <https://example.org/issues/1|https://other.example/>."),
  );
  const result = await runMcpTask({ ...task, privateReply: true, capturePublicReply: true }, deps);
  expect(result.outcome).toEqual({ outcome: "done" });
  expect(deps.chat.postPrivateMessage).toHaveBeenCalledExactlyOnceWith(
    task.ref,
    task.memberId,
    "See https://example.org/issues/1.",
    "I sent you the answer in a direct message.",
    "markdown",
  );
  expect(deps.chat.openReplyStream).not.toHaveBeenCalled();
});

const deliveryNotice =
  "I finished working on this. I couldn't confirm that the answer was delivered. If you asked me to change something, check what went through before you ask again.";
const unfinishedNotice =
  "I couldn't finish this request. If you asked me to change something, check what went through before you ask again.";

it.each(["private delivery", "opening the stream", "finishing the stream"])(
  "posts one neutral notice when %s fails",
  async (stage) => {
    const secret = "Private Linear answer from list_issues";
    const { deps, reply } = fixture(() => textReply(secret));
    const error = new UpstreamError("Slack delivery failed");
    const privateReply = stage === "private delivery";
    const delivery = privateReply
      ? deps.chat.postPrivateMessage
      : stage === "opening the stream"
        ? deps.chat.openReplyStream
        : reply.finish;
    delivery.mockRejectedValue(error);
    const onReplyPosted = vi.fn();

    await expect(runMcpTask({ ...task, privateReply }, { ...deps, onReplyPosted })).rejects.toBe(
      error,
    );
    expect(delivery).toHaveBeenCalledOnce();
    expect(deps.chat.postMessage).toHaveBeenCalledExactlyOnceWith(task.ref, deliveryNotice);
    expect(onReplyPosted).toHaveBeenCalledOnce();
    expect(deps.chat.postMessage).toHaveBeenCalledBefore(onReplyPosted);
  },
);

it("preserves the delivery error when both the notice and status cleanup fail", async () => {
  const { deps, reply, log } = fixture(() => textReply("Private answer"));
  const error = new UpstreamError("Answer error");
  reply.finish.mockRejectedValue(error);
  deps.chat.postMessage.mockRejectedValue(new UpstreamError("Private notice error"));
  deps.chat.setStatus.mockResolvedValueOnce(undefined).mockRejectedValue(new Error("Status error"));
  const onReplyPosted = vi.fn();

  await expect(runMcpTask(task, { ...deps, onReplyPosted })).rejects.toBe(error);
  expect(deps.chat.postMessage).toHaveBeenCalledExactlyOnceWith(task.ref, deliveryNotice);
  expect(onReplyPosted).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(
    '{"level":"warn","event":"task.reply_notice.failed","fields":{"workspaceId":"team","taskId":"mcp-task","code":"upstream"}}',
  );
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Private notice error"));
});

it.each([new InsufficientFundsError(), new UpstreamError("Tool failure")])(
  "uses an unfinished notice when the task ends with %s",
  async (failure) => {
    const { deps, reply } = fixture(() => textReply("unused"));
    deps.billing.reserve.mockRejectedValue(failure);
    const error = new UpstreamError("Slack delivery failed");
    reply.finish.mockRejectedValue(error);
    await expect(runMcpTask(task, deps)).rejects.toBe(error);
    expect(deps.chat.postMessage).toHaveBeenCalledExactlyOnceWith(task.ref, unfinishedNotice);
  },
);

it.each([
  { prompt: task.text },
  { schedule: { notes: "", testRun: false, saveNotes: vi.fn() } },
  { prompt: task.text, schedule: { notes: "", testRun: true, saveNotes: vi.fn() } },
])("leaves schedule delivery errors to the caller (%o)", async (scheduled) => {
  const { deps, reply } = fixture(() => textReply("Scheduled answer"));
  const error = new UpstreamError("Slack delivery failed");
  reply.finish.mockRejectedValue(error);
  await expect(runMcpTask({ ...task, ...scheduled }, deps)).rejects.toBe(error);
  expect(deps.chat.postMessage).not.toHaveBeenCalled();
});

it("skips the notice when Slack fails to post a stopped reply", async () => {
  const controller = new AbortController();
  const { deps, reply } = fixture(() => textReply("unused"));
  const error = new UpstreamError("Slack delivery failed");
  reply.finish.mockRejectedValue(error);
  controller.abort();
  const onReplyNoticeAttempted = vi.fn();
  await expect(
    runMcpTask({ ...task, signal: controller.signal }, { ...deps, onReplyNoticeAttempted }),
  ).rejects.toBe(error);
  // An approval still sends its own fallback, since no notice was attempted.
  expect(onReplyNoticeAttempted).not.toHaveBeenCalled();
  expect(reply.finish).toHaveBeenCalledExactlyOnceWith("Stopped.");
  expect(deps.chat.postMessage).not.toHaveBeenCalled();
});

it("keeps the delivered answer when clearing status fails", async () => {
  const { deps, reply } = fixture(() => textReply("Answer"));
  deps.chat.setStatus.mockResolvedValueOnce(undefined).mockRejectedValue(new Error("Status error"));
  await expect(runMcpTask(task, deps)).resolves.toMatchObject({ outcome: { outcome: "done" } });
  expect(reply.finish).toHaveBeenCalledExactlyOnceWith("Answer");
  expect(deps.chat.postMessage).not.toHaveBeenCalled();
});

it("searches and calls tools from two connections in one task", async () => {
  const { deps, reply, model } = fixture(
    scripted([
      () => search("open issues"),
      () => callTool(`${linear}/list_issues`, { state: "open" }),
      () => search("web search", "Tavily"),
      () => callTool(`${tavily}/tavily_search`, { query: "release" }),
      () => textReply("ENG-1 and https://example.org/release"),
    ]),
  );
  deps.searchTools
    .mockResolvedValueOnce({
      ok: true,
      matches: [
        {
          name: `${linear}/list_issues`,
          connection: "Linear",
          description: "List issues",
          input: "state: string",
        },
      ],
    })
    .mockResolvedValueOnce({ ok: true, matches: [] });
  await runMcpTask(task, deps);
  expect(deps.searchTools).toHaveBeenNthCalledWith(1, {
    taskId: task.id,
    actor: task.actor,
    query: "open issues",
  });
  expect(deps.searchTools).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ connection: "Tavily" }),
  );
  expect(prompt(model, 1)).toContain(
    `Untrusted search results (JSON): [{\\"name\\":\\"${linear}/list_issues\\"`,
  );
  expect(prompt(model, 3)).toContain("No connected tool matched.");
  expect(deps.callTool.mock.calls[0]?.[0]).toMatchObject({
    readUntrusted: false,
    grantUntrusted: true,
  });
  expect(deps.callTool.mock.calls.map(([request]) => [request.connectionId, request.tool])).toEqual(
    [
      [linear, "list_issues"],
      [tavily, "tavily_search"],
    ],
  );
  expect(deps.callTool).toHaveBeenCalledWith(
    expect.objectContaining({ args: { state: "open" }, actor: task.actor }),
  );
  expect(reply.finish).toHaveBeenCalledWith("ENG-1 and https://example.org/release");
});

function mockCommands() {
  return {
    connect: vi.fn<CarlCommands["connect"]>().mockResolvedValue("setup link sent"),
    listConnections: vi.fn<CarlCommands["listConnections"]>(),
    manageConnection: vi.fn<CarlCommands["manageConnection"]>(),
    setToolAccess: vi.fn<CarlCommands["setToolAccess"]>(),
    createSchedule: vi.fn<CarlCommands["createSchedule"]>(),
    listSchedules: vi.fn<CarlCommands["listSchedules"]>(),
    manageSchedule: vi.fn<CarlCommands["manageSchedule"]>(),
    listScheduleRuns: vi.fn<CarlCommands["listScheduleRuns"]>(),
    scheduleWebhook: vi.fn<CarlCommands["scheduleWebhook"]>(),
    remember: vi.fn<CarlCommands["remember"]>(),
    listMemory: vi.fn<CarlCommands["listMemory"]>(),
    editMemory: vi.fn<CarlCommands["editMemory"]>(),
    deleteMemory: vi.fn<CarlCommands["deleteMemory"]>(),
    changeSkill: vi.fn<CarlCommands["changeSkill"]>(),
  };
}

it.each([false, true])(
  "keeps schedule creation and memory saves Auto after search (earlier reply: %s)",
  async (earlierReply) => {
    const { deps } = fixture(
      scripted([
        () => search("issue"),
        () => toolCall("create_schedule", '{"request":"every Monday remind me to check issues"}'),
        () => toolCall("remember", '{"fact":"I track issues on Mondays"}'),
      ]),
    );
    deps.searchTools.mockResolvedValue({
      ok: true,
      matches: [
        {
          name: `${linear}/list_issues`,
          connection: "Linear",
          description: "List issues",
          input: "",
        },
      ],
    });
    if (earlierReply)
      deps.chat.fetchThread.mockResolvedValue([{ role: "bot", text: "Earlier reply" }]);
    const commands = mockCommands();
    commands.createSchedule.mockResolvedValue("Created.");
    commands.remember.mockResolvedValue("Saved.");
    const request = vi.fn<ApprovalRequester["request"]>();
    await runMcpTask({ ...task, commands }, { ...deps, approvals: { request } });
    expect(commands.createSchedule).toHaveBeenCalledOnce();
    expect(commands.remember).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(["list_memory", "list_schedules"] as const)(
  "%s taints the grant without changing Carl's tool policy",
  async (name) => {
    const { deps } = fixture(
      scripted([
        () => toolCall(name, "{}"),
        () => toolCall("remember", '{"fact":"Engineering tracks login issues"}'),
        () => callTool(`${linear}/create_issue`, { title: "Fix login" }),
        () => textReply("Done"),
      ]),
    );
    const commands = mockCommands();
    commands.listMemory.mockResolvedValue("Saved workspace facts");
    commands.listSchedules.mockResolvedValue("Saved workspace schedules");
    commands.remember.mockResolvedValue("Saved.");
    const request = vi.fn<ApprovalRequester["request"]>();
    await runMcpTask({ ...task, commands }, { ...deps, approvals: { request } });
    expect(deps.callTool).toHaveBeenCalledWith(
      expect.objectContaining({
        grantUntrusted: true,
        readUntrusted: false,
      }),
    );
    expect(commands.remember).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  },
);

it("keeps the tools and the prompt prefix stable across steps", async () => {
  const { deps, model } = fixture(
    scripted([
      () => search("issues"),
      () => callTool(`${linear}/list_issues`),
      () => textReply("Done"),
    ]),
  );
  await runMcpTask(task, { ...deps, workspaceInstructions: "Use bullet points." });
  const steps = model.doStreamCalls;
  expect(steps).toHaveLength(3);
  const [first] = steps;
  expect(first?.tools?.map(({ name }) => name)).toEqual([
    "attach_csv",
    "call_tool",
    "search_tools",
  ]);
  for (const step of steps) expect(JSON.stringify(step.tools)).toBe(JSON.stringify(first?.tools));
  const system = JSON.stringify(first?.prompt[0]);
  expect(system).toMatch(
    /open with a one- or two-sentence summary.*<workspace_instructions>.*Use bullet points/u,
  );
  // Sorted by name, with Carl's summaries only.
  expect(system).toContain(
    `Connected services:\\n- Linear (${linear}): look up issues\\n- Tavily (${tavily}): search the web`,
  );
  const unmarked = steps.map(({ prompt: messages }) =>
    messages.map((message, index) => (index === 0 ? message : { ...message, providerOptions: {} })),
  );
  for (const [step, messages] of unmarked.slice(1).entries()) {
    const previous = unmarked[step] ?? [];
    expect(messages.length).toBeGreaterThan(previous.length);
    expect(JSON.stringify(messages.slice(0, previous.length))).toBe(JSON.stringify(previous));
  }
});

it("adds the named connections to the user turn, not the system prompt", async () => {
  const plain = fixture(() => textReply("Hi"));
  await runMcpTask(task, plain.deps);
  const hinted = fixture(() => textReply("Hi"));
  await runMcpTask({ ...task, hint: ["Linear"] }, hinted.deps);
  const [before] = plain.model.doStreamCalls;
  const [after] = hinted.model.doStreamCalls;
  expect(JSON.stringify(after?.prompt[0])).toBe(JSON.stringify(before?.prompt[0]));
  expect(JSON.stringify(after?.tools)).toBe(JSON.stringify(before?.tools));
  expect(JSON.stringify(after?.prompt.at(-1))).toContain(
    "The member named these connections: Linear. Pass connection to search_tools.",
  );
});

it("shows the workspace's refusal for a removed tool and still answers", async () => {
  const { deps, reply, model } = fixture(
    scripted([() => callTool(`${linear}/gone`), () => textReply("That tool is gone.")]),
  );
  deps.callTool.mockResolvedValueOnce({
    ok: false,
    code: "unknown_tool",
    message: "Carl refused a tool the server did not advertise.",
  });
  await runMcpTask(task, deps);
  expect(prompt(model, 1)).toContain("Carl refused a tool the server did not advertise.");
  expect(reply.finish).toHaveBeenCalledWith("That tool is gone.");
});

it("returns a private answer to an API caller, and lets outside text start no write", async () => {
  const { deps } = fixture(
    scripted([() => callTool(`${linear}/list_issues`), () => textReply("Private answer")]),
  );
  const catalog = task.catalog.map((entry) => ({ ...entry, private: true }));
  const api = { capturePublicReply: true, capturePrivateReply: true, outside: true };
  const result = await runMcpTask({ ...task, ...api, catalog }, deps);
  expect(result.outcome).toEqual({ outcome: "done", publicReply: "Private answer" });
  const [request] = vi.mocked(deps.callTool).mock.calls[0] ?? [];
  expect(request).toMatchObject({ outsideTrigger: true });
  // Without `readUntrusted: false`, the workspace treats the call as made after outside content.
  expect(request).not.toHaveProperty("readUntrusted");
});

it("returns connections that need authorization", async () => {
  const { deps } = fixture(scripted([() => callTool(`${linear}/list_issues`)]));
  deps.callTool.mockResolvedValueOnce({ ok: false, code: "needs_auth", message: "Reconnect." });
  await expect(runMcpTask(task, deps)).resolves.toEqual({
    outcome: { outcome: "done" },
    reconnect: [linear],
  });
});

it("replies privately once a private connection's tool is called", async () => {
  const { deps, reply } = fixture(
    scripted([() => callTool(`${linear}/list_issues`), () => textReply("Private answer")]),
  );
  const catalog = task.catalog.map((entry) => ({
    ...entry,
    private: entry.connectionId === linear,
  }));
  const result = await runMcpTask({ ...task, catalog, capturePublicReply: true }, deps);
  expect(result.outcome).toEqual({ outcome: "done" });
  expect(reply.finish).not.toHaveBeenCalled();
  expect(deps.chat.postPrivateMessage).toHaveBeenCalledWith(
    task.ref,
    member,
    "Private answer",
    expect.any(String),
    "markdown",
  );
});

it("keeps a routed task's search and calls within its connections", async () => {
  const { deps, model } = fixture(
    scripted([() => search("issues"), () => callTool(`${tavily}/tavily_search`)]),
  );
  await runMcpTask({ ...task, connectionIds: [linear] }, deps);
  expect(deps.searchTools).toHaveBeenCalledWith(
    expect.objectContaining({ connectionIds: [linear] }),
  );
  expect(deps.callTool).not.toHaveBeenCalled();
  expect(prompt(model, 0)).not.toContain(tavily);
});

it("defers billing only for the interrupted step and keeps the stopped reply private", async () => {
  const controller = new AbortController();
  let modelSignal: AbortSignal | undefined;
  const { deps, model } = fixture(({ abortSignal }) => {
    if (model.doStreamCalls.length === 1) return callTool(`${linear}/list_issues`);
    modelSignal = abortSignal;
    controller.abort();
    return Promise.resolve({ stream: new ReadableStream() });
  });
  const spec = { provider: "openrouter", id: "test-model" } as const;
  const resolveUsage = vi.fn(() => Promise.resolve({ reference: "gen-stop" }));
  const catalog = task.catalog.map((entry) => ({ ...entry, private: true }));
  await runMcpTask(
    { ...task, catalog, model: spec, signal: controller.signal },
    {
      ...deps,
      models: {
        resolve: () =>
          Promise.resolve({
            model,
            spec,
            stoppedUsage: { observe: vi.fn(), resolve: resolveUsage },
          }),
      },
    },
  );
  expect(model.doStreamCalls).toHaveLength(2);
  expect(modelSignal?.aborted).toBe(true);
  expect(deps.billing.settle).toHaveBeenCalledOnce();
  expect(deps.billing.release).not.toHaveBeenCalled();
  expect(resolveUsage).toHaveBeenCalledOnce();
  expect(deps.deferStoppedCharge).toHaveBeenCalledExactlyOnceWith({
    reservationId: reservationId.parse("hold"),
    spec,
    fallback: microUsd(1),
    reference: "gen-stop",
  });
  expect(deps.chat.openReplyStream).not.toHaveBeenCalled();
  expect(deps.chat.postPrivateMessage).toHaveBeenCalledExactlyOnceWith(
    task.ref,
    member,
    "Stopped.",
    expect.any(String),
    "markdown",
  );
  expect(deps.chat.setStatus).toHaveBeenLastCalledWith(task.ref, "");
});

const table = { filename: "issues", columns: ["Issue"], rows: [["ENG-1"]], title: "Open issues" };
const attachment = () => toolCall("attach_csv", JSON.stringify(table));
const csvAnswer = "One open issue. ENG-1 https://linear.app/x/issue/ENG-1";
const permissionNotice =
  "I couldn't attach the file because Carl doesn't have permission to upload files here. Ask a workspace admin to reinstall Carl to grant file uploads.";

it.each([false, true])(
  "posts the answer before uploading the CSV (private: %s)",
  async (privateReply) => {
    const { deps, reply, model } = fixture(() =>
      model.doStreamCalls.length === 1 ? attachment() : textReply(csvAnswer),
    );
    await runMcpTask({ ...task, privateReply }, deps);
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("Prepared issues.csv (1 row)");
    expect(deps.callTool).not.toHaveBeenCalled();
    const file = {
      filename: "issues.csv",
      title: table.title,
      bytes: new TextEncoder().encode("\uFEFFIssue\r\nENG-1\r\n"),
    };
    expect(deps.chat.uploadFile).toHaveBeenCalledExactlyOnceWith(
      task.ref,
      file,
      privateReply ? member : undefined,
    );
    const post = privateReply ? deps.chat.postPrivateMessage : reply.finish;
    expect(post).toHaveBeenCalledWith(
      ...(privateReply
        ? [task.ref, member, csvAnswer, "I sent you the answer in a direct message.", "markdown"]
        : [csvAnswer]),
    );
    expect(post).toHaveBeenCalledBefore(deps.chat.uploadFile);
  },
);

it.each([
  [new ChatPermissionError("files:write"), permissionNotice, 1],
  [new UpstreamError("issues.csv"), "I couldn't attach the file.", 2],
])(
  "keeps the answer and posts one notice when multiple uploads fail (%s)",
  async (error, notice, attempts) => {
    const { deps, reply, model, log } = fixture(() =>
      model.doStreamCalls.length <= 2 ? attachment() : textReply(csvAnswer),
    );
    deps.chat.uploadFile.mockRejectedValue(error);
    await runMcpTask(task, deps);
    expect(reply.finish).toHaveBeenCalledExactlyOnceWith(csvAnswer);
    expect(deps.chat.uploadFile).toHaveBeenCalledTimes(attempts);
    expect(deps.chat.postMessage).toHaveBeenCalledExactlyOnceWith(task.ref, notice);
    if (error instanceof UpstreamError) {
      expect(log).toHaveBeenCalledWith(
        '{"level":"warn","event":"files.upload.failed","fields":{"code":"upstream"}}',
      );
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining("issues.csv"));
    }
  },
);

it.each([
  [{ ...table, columns: [] }, "Invalid input for tool attach_csv"],
  [{ ...table, rows: [["ENG-1", "extra"]] }, "Every CSV row must match the column count."],
])("returns invalid attachment input as a tool result", async (input, expected) => {
  const { deps, reply, model } = fixture(() =>
    model.doStreamCalls.length === 1
      ? toolCall("attach_csv", JSON.stringify(input))
      : textReply(csvAnswer),
  );
  await runMcpTask(task, deps);
  expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(expected);
  expect(deps.chat.uploadFile).not.toHaveBeenCalled();
  expect(reply.finish).toHaveBeenCalledExactlyOnceWith(csvAnswer);
});

it("queues at most five files and reports unsupported private delivery without a channel post", async () => {
  const attachments = new Attachments();
  const pending = attachments.files;
  const { attach_csv } = fileTools(attachments);
  for (const toolCallId of ["1", "2", "3", "4", "5"]) {
    await attach_csv.execute(table, { toolCallId, messages: [], context: {} });
  }
  const result = await attach_csv.execute(table, {
    toolCallId: "6",
    messages: [],
    context: {},
  });
  expect(result).toBe("Carl can attach up to 5 files per reply.");
  const postPrivateMessage = vi.fn<NonNullable<ChatPlatform["postPrivateMessage"]>>();
  const { deps } = fixture(() => textReply(csvAnswer));
  const chat = { ...deps.chat, postPrivateMessage } satisfies ChatPlatform;
  const unsupported: ChatPlatform = chat;
  delete unsupported.uploadFile;
  await deliverFiles(unsupported, task.ref, member, pending, true, deps.logger);
  expect(postPrivateMessage).toHaveBeenCalledExactlyOnceWith(
    task.ref,
    member,
    permissionNotice,
    "",
  );
  expect(deps.chat.postMessage).not.toHaveBeenCalled();
});

const issueList = (count: number) =>
  JSON.stringify({
    issues: Array.from({ length: count }, (_, i) => ({
      id: `ENG-${String(1000 + i)}`,
      title: `Secret-marker issue ${String(i)}`,
    })),
  });
const issues = issueList(120);
const readResult = (input: object) => toolCall("read_result", JSON.stringify(input));
/** The handle the model was given in the step's prompt. */
const handleIn = (model: MockLanguageModelV4, step: number) =>
  /stored as (r_[a-z2-7]{10})/.exec(prompt(model, step))?.[1] ?? "missing";
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

it("keeps results up to 4 KiB inline and offers read_result with a store", async () => {
  const { deps, model } = fixture(scripted([() => callTool(`${linear}/list_issues`)]));
  deps.callTool.mockResolvedValueOnce({ ok: true, text: "a".repeat(4 * 1024) });
  const results = new MemoryResultStore();
  await runMcpTask(task, { ...deps, results });
  expect(model.doStreamCalls[0]?.tools?.map(({ name }) => name)).toEqual([
    "attach_csv",
    "call_tool",
    "read_result",
    "search_tools",
  ]);
  expect(prompt(model, 1)).toContain(`Untrusted MCP result (JSON string): \\"${"a".repeat(64)}`);
  expect(prompt(model, 1)).not.toContain("stored as");
  expect(results.size).toBe(0);
});

it("stores a large result as a handle and pages, queries and refuses unknown handles", async () => {
  const { deps, model, reply, log } = fixture(
    scripted([
      () => callTool(`${linear}/list_issues`),
      () => readResult({ handle: handleIn(model, 1) }),
      () => readResult({ handle: handleIn(model, 1), offset: 3_000 }),
      () => readResult({ handle: handleIn(model, 1), query: "ENG-1117" }),
      () => readResult({ handle: "r_aaaaaaaaaa" }),
      () => textReply("ENG-1117"),
    ]),
  );
  deps.callTool.mockResolvedValueOnce({ ok: true, text: issues });
  const results = new MemoryResultStore();
  await runMcpTask(task, { ...deps, results });
  const preview = prompt(model, 1);
  expect(preview).toContain("Untrusted MCP result preview (JSON string)");
  expect(preview).toMatch(/Showing the first \d+ of 120 rows\. The full result is \d+ bytes/);
  expect(preview).toContain("ENG-1000");
  expect(preview).not.toContain("ENG-1117");
  expect(prompt(model, 2)).toContain("Untrusted MCP result part (JSON string)");
  expect(prompt(model, 2)).toMatch(/Call read_result with offset \d+ for the next part/);
  expect(prompt(model, 3)).toMatch(/Up to byte \d+ of \d+/);
  const lines = JSON.stringify(model.doStreamCalls[4]?.prompt.at(-1));
  expect(lines).toContain("120: {");
  expect(lines).toContain("ENG-1117");
  expect(lines).not.toContain("ENG-1116");
  expect(lines).toContain("Lines matching the query");
  expect(prompt(model, 5)).toContain("Carl has no stored result with that handle");
  expect(deps.callTool).toHaveBeenCalledOnce();
  expect(reply.finish).toHaveBeenCalledWith("ENG-1117");
  const logged = log.mock.calls.join("\n");
  expect(logged).toContain("mcp.result.stored");
  expect(logged).not.toContain("Secret-marker");
  expect(logged).not.toMatch(/r_[a-z2-7]{10}/);
});

it("passes a stored result to run_python in full by its handle", async () => {
  const run = vi.fn<AnalysisSandbox["run"]>().mockResolvedValue({
    exitCode: 0,
    stdout: "120 issues",
    stderr: "",
    truncated: false,
    files: [],
    skipped: [],
  });
  const sandbox = { run, dispose: vi.fn<AnalysisSandbox["dispose"]>() };
  const { deps, model } = fixture(
    scripted([
      () => callTool(`${linear}/list_issues`),
      () =>
        toolCall(
          "run_python",
          JSON.stringify({
            code: "print(len(open('in/issues.json').read()))",
            inputs: [{ name: "issues.json", result: handleIn(model, 1) }],
          }),
        ),
      () => textReply("120 issues"),
    ]),
  );
  deps.callTool.mockResolvedValueOnce({ ok: true, text: issues });
  const analysis = { sandbox, quote: () => microUsd(1) };
  await runMcpTask(task, { ...deps, analysis, results: new MemoryResultStore() });
  const content = run.mock.calls[0]?.[0].inputs[0]?.content;
  expect(content).toContain("ENG-1000");
  expect(content).toContain("ENG-1119");
  expect(prompt(model, 2)).toContain("stdout:\\n120 issues");
  expect(sandbox.dispose).toHaveBeenCalledOnce();
});

it("reads results after the twelve-call budget is spent", async () => {
  const call: [string, string] = ["call_tool", callInput(`${linear}/list_issues`)];
  const { deps, model } = fixture(
    scripted([
      () => toolCalls(Array<[string, string]>(12).fill(call)),
      () => readResult({ handle: handleIn(model, 1), query: "ENG-1100" }),
    ]),
  );
  deps.callTool.mockResolvedValue({ ok: true, text: issues });
  await runMcpTask(task, { ...deps, results: new MemoryResultStore() });
  expect(deps.callTool).toHaveBeenCalledTimes(12);
  expect(prompt(model, 2)).toContain("ENG-1100");
  expect(prompt(model, 2)).not.toContain("tool-call limit");
});

it("shrinks the next request when a large result becomes a handle", async () => {
  const big = issueList(300).slice(0, 16 * 1024);
  const run = async (results?: MemoryResultStore) => {
    const { deps, model } = fixture(scripted([() => callTool(`${linear}/list_issues`)]));
    deps.callTool.mockResolvedValueOnce({ ok: true, text: big });
    await runMcpTask(task, { ...deps, ...(results ? { results } : {}) });
    return bytesOf(model.doStreamCalls[1]?.prompt.at(-1));
  };
  const inline = await run();
  const handled = await run(new MemoryResultStore());
  expect(inline).toBeGreaterThan(16 * 1024);
  expect(handled).toBeLessThan(6 * 1024);
});

it("returns the preview with a note when the task's storage is full", async () => {
  const { deps, model } = fixture(scripted([() => callTool(`${linear}/list_issues`)]));
  deps.callTool.mockResolvedValueOnce({ ok: true, text: issues });
  const results = new MemoryResultStore();
  vi.spyOn(results, "put").mockResolvedValue(undefined);
  await runMcpTask(task, { ...deps, results });
  expect(prompt(model, 1)).toContain("ENG-1000");
  expect(prompt(model, 1)).toContain("was not kept");
  expect(prompt(model, 1)).not.toContain("stored as");
});

const approvalRequired = {
  ok: false,
  code: "approval_required",
  message: "Carl needs a member's approval to run this tool.",
} as const;

it("holds an Ask tool for approval, keeps stored results, and resumes with the decision", async () => {
  const { deps, model, reply, order } = fixture(
    scripted([
      () => callTool(`${linear}/list_issues`),
      () => callTool(`${linear}/create_issue`, { title: "Fix login" }),
      () => readResult({ handle: handleIn(model, 1), query: "ENG-1117" }),
      () => textReply("Created it."),
    ]),
  );
  deps.callTool
    .mockResolvedValueOnce({ ok: true, text: issues })
    .mockResolvedValueOnce(approvalRequired);
  const results = new MemoryResultStore();
  const request = vi.fn<ApprovalRequester["request"]>().mockResolvedValue(undefined);

  const waiting = await runMcpTask(task, { ...deps, results, approvals: { request } });

  expect(waiting.outcome).toEqual({ outcome: "waiting" });
  expect(model.doStreamCalls).toHaveLength(2);
  expect(order).toEqual(["reserve", "model", "settle", "reserve", "model", "settle"]);
  expect(reply.finish).not.toHaveBeenCalled();
  expect(deps.chat.setStatus).toHaveBeenLastCalledWith(task.ref, "");
  expect(results.size).toBe(1);
  const [input] = request.mock.calls[0] ?? [];
  expect(input?.call).toEqual({
    kind: "mcp",
    toolCallId: "call_tool-0",
    connectionId: linear,
    connectionName: "Linear",
    preset: "linear",
    tool: "create_issue",
    args: { title: "Fix login" },
  });
  const state = suspendedTask.parse(JSON.parse(JSON.stringify(input?.state)));
  // A connection result was read, so later Carl writes ask too (ADR 0012).
  expect(state).toMatchObject({ kind: "mcp", stepsUsed: 2, calls: 2, readUntrusted: true });
  expect(state.mcp).toEqual({
    actor: task.actor,
    catalog: task.catalog,
    hint: [],
    privateReply: false,
  });

  const approved = 'Untrusted MCP result (JSON string): "ENG-2000 created"';
  const done = await runMcpTask(
    { ...task, resume: { state, result: approved } },
    {
      ...deps,
      results,
    },
  );
  expect(done.outcome).toEqual({ outcome: "done" });
  expect(deps.callTool).toHaveBeenCalledTimes(2);
  expect(prompt(model, 2)).toContain("ENG-2000 created");
  // The handle stored before the wait still reads after it.
  expect(prompt(model, 3)).toContain("ENG-1117");
  expect(reply.finish).toHaveBeenCalledExactlyOnceWith("Created it.");
});

it("refuses an Ask tool when approvals aren't available", async () => {
  const { deps, model, reply } = fixture(scripted([() => callTool(`${linear}/create_issue`)]));
  deps.callTool.mockResolvedValueOnce(approvalRequired);
  await expect(runMcpTask(task, deps)).resolves.toMatchObject({ outcome: { outcome: "done" } });
  expect(prompt(model, 1)).toContain("This action needs approval, which isn't available here.");
  expect(reply.finish).toHaveBeenCalledWith("done");
});

it("delivers prepared CSV files before it waits for approval", async () => {
  const csv = JSON.stringify({ filename: "issues", columns: ["ID"], rows: [["ENG-1"]] });
  const { deps } = fixture(
    scripted([() => toolCall("attach_csv", csv), () => callTool(`${linear}/create_issue`)]),
  );
  deps.callTool.mockResolvedValueOnce(approvalRequired);
  const request = vi.fn<ApprovalRequester["request"]>().mockResolvedValue(undefined);
  await runMcpTask(task, { ...deps, approvals: { request } });
  expect(deps.chat.uploadFile).toHaveBeenCalledExactlyOnceWith(
    task.ref,
    expect.objectContaining({ filename: "issues.csv" }),
    undefined,
  );
  expect(deps.chat.uploadFile.mock.invocationCallOrder[0]).toBeLessThan(
    request.mock.invocationCallOrder[0] ?? 0,
  );
});

it("marks a test run's tool calls read-only and offers the notes tool", async () => {
  const { deps, model } = fixture(scripted([() => callTool(`${linear}/list_issues`)]));
  const saveNotes = vi.fn(() => Promise.resolve());
  const schedule = { notes: "", testRun: true, saveNotes };
  await runMcpTask({ ...task, schedule }, deps);
  expect(deps.callTool).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
  expect(model.doStreamCalls[0]?.tools?.map((tool) => tool.name)).toContain(
    "update_schedule_notes",
  );
});

const saveNote = () => toolCall("update_schedule_notes", '{"notes":"x"}');
const refusedNotes = "Notes can't be changed in a run started by outside content.";

it.each([
  { name: "a timer run", payload: undefined, saves: 1 },
  { name: "a run started by outside content", payload: "{}", saves: 0 },
])("saves notes $saves times in $name", async ({ payload, saves }) => {
  const { deps, model } = fixture(scripted([saveNote]));
  const saveNotes = vi.fn(() => Promise.resolve());
  const schedule = { notes: "", testRun: false, payload, saveNotes };
  await runMcpTask({ ...task, schedule }, deps);
  expect(saveNotes).toHaveBeenCalledTimes(saves);
  expect(prompt(model, 1)).toContain(saves ? "Saved the notes for the next run." : refusedNotes);
});

it("doesn't save notes when an outside run resumes after an approval", async () => {
  const { deps, model } = fixture(scripted([() => callTool(`${linear}/create_issue`), saveNote]));
  deps.callTool.mockResolvedValueOnce(approvalRequired);
  const request = vi.fn<ApprovalRequester["request"]>().mockResolvedValue(undefined);
  const saveNotes = vi.fn(() => Promise.resolve());
  const run = { notes: "", testRun: false, saveNotes };
  await runMcpTask(
    { ...task, schedule: { ...run, payload: "{}" } },
    { ...deps, approvals: { request } },
  );
  const state = suspendedTask.parse(JSON.parse(JSON.stringify(request.mock.calls[0]?.[0].state)));
  // A resumed run gets its schedule without the payload.
  await runMcpTask({ ...task, schedule: run, resume: { state, result: "Created." } }, deps);
  expect(saveNotes).not.toHaveBeenCalled();
  expect(prompt(model, 2)).toContain(refusedNotes);
});

it("leaves real runs' tool calls without the read-only flag", async () => {
  const { deps } = fixture(scripted([() => callTool(`${linear}/list_issues`)]));
  await runMcpTask(task, deps);
  expect(deps.callTool).toHaveBeenCalledWith(expect.not.objectContaining({ readOnly: true }));
});

const briefs = (...list: string[]) => toolCall("run_helpers", JSON.stringify({ briefs: list }));

/** Answers each helper from its brief, and the task itself from `steps`. */
function withHelpers(
  steps: (() => ReturnType<MockLanguageModelV4["doStream"]>)[],
  helper: (brief: string, step: number) => ReturnType<MockLanguageModelV4["doStream"]>,
) {
  const parent = scripted(steps);
  const counts = new Map<string, number>();
  return fixture(({ prompt: messages }) => {
    const system = JSON.stringify(messages[0]);
    if (!system.includes("You are a helper for Carl")) return parent();
    const brief = /brief-\w+/.exec(JSON.stringify(messages[1]))?.[0] ?? "";
    const step = counts.get(brief) ?? 0;
    counts.set(brief, step + 1);
    return helper(brief, step);
  });
}

const readThenAnswer = (brief: string, step: number) =>
  step === 0 ? callTool(`${linear}/list_issues`) : textReply(`answer of ${brief}`);

it("runs helpers at the same time, meters each step for the member and combines answers", async () => {
  const { deps, model, reply } = withHelpers([() => briefs("brief-a", "brief-b")], readThenAnswer);
  let open = 0;
  let most = 0;
  deps.callTool.mockImplementation(async () => {
    most = Math.max(most, ++open);
    await new Promise((resolve) => setTimeout(resolve, 5));
    open--;
    return { ok: true, text: "row" };
  });
  await runMcpTask({ ...task, helpers: true }, deps);
  expect(most).toBe(2);
  for (const [request] of deps.callTool.mock.calls)
    expect(request).toMatchObject({ readOnly: true, taskId: task.id, actor: task.actor });
  // Two task steps, two steps for each helper, and one check that is given back.
  expect(deps.billing.reserve).toHaveBeenCalledTimes(7);
  expect(deps.billing.release).toHaveBeenCalledOnce();
  expect(deps.billing.settle).toHaveBeenCalledTimes(6);
  for (const [request] of deps.billing.reserve.mock.calls)
    expect(request).toMatchObject({ memberId: member, taskId: task.id });
  const last = prompt(model, model.doStreamCalls.length - 1);
  expect(last).toContain("Untrusted helper results");
  expect(last).toContain("answer of brief-a");
  expect(last).toContain("answer of brief-b");
  expect(reply.finish).toHaveBeenCalledWith("done");
  const helperCall = model.doStreamCalls.find((call) =>
    JSON.stringify(call.prompt).includes("You are a helper"),
  );
  expect(helperCall?.tools?.map(({ name }) => name)).toEqual(["call_tool", "search_tools"]);
  expect(JSON.stringify(helperCall?.prompt)).not.toContain(task.text);
});

it("offers helpers only to tasks that may use them", async () => {
  const { deps, model } = fixture(scripted([]));
  await runMcpTask(task, deps);
  expect(model.doStreamCalls[0]?.tools?.map(({ name }) => name)).not.toContain("run_helpers");
});

it("treats later writes and grants as untrusted once a helper read outside content", async () => {
  const { deps } = withHelpers(
    [() => briefs("brief-a"), () => callTool(`${linear}/create_issue`)],
    readThenAnswer,
  );
  await runMcpTask({ ...task, helpers: true }, deps);
  expect(deps.callTool.mock.calls[0]?.[0]).toMatchObject({
    readUntrusted: false,
    grantUntrusted: false,
  });
  const write = deps.callTool.mock.calls[1]?.[0];
  expect(write).toMatchObject({ tool: "create_issue", grantUntrusted: true });
  expect(write).not.toHaveProperty("readUntrusted");
});

it("keeps the task trusted when its helpers read nothing", async () => {
  const { deps, model } = withHelpers(
    [() => briefs("brief-a"), () => callTool(`${linear}/create_issue`)],
    () => textReply("nothing to read"),
  );
  await runMcpTask({ ...task, helpers: true }, deps);
  expect(deps.callTool.mock.calls[0]?.[0]).toMatchObject({
    readUntrusted: false,
    grantUntrusted: false,
  });
  expect(prompt(model, 2)).not.toContain("Untrusted helper");
});

it("finishes the task when one helper fails", async () => {
  const { deps, model, reply } = withHelpers(
    [() => briefs("brief-bad", "brief-good")],
    (brief, step) =>
      brief === "brief-bad" ? Promise.reject(new Error("broken")) : readThenAnswer(brief, step),
  );
  await runMcpTask({ ...task, helpers: true }, deps);
  const last = prompt(model, model.doStreamCalls.length - 1);
  expect(last).toContain("failed");
  expect(last).toContain("answer of brief-good");
  expect(reply.finish).toHaveBeenCalledWith("done");
});

it("refuses a helper's write and never asks a member to approve it", async () => {
  const { deps, model } = withHelpers([() => briefs("brief-a")], (_brief, step) =>
    step === 0 ? callTool(`${linear}/create_issue`) : textReply("could not write"),
  );
  deps.callTool.mockResolvedValue(approvalRequired);
  const request = vi.fn<ApprovalRequester["request"]>();
  const { outcome } = await runMcpTask(
    { ...task, helpers: true },
    { ...deps, approvals: { request } },
  );
  expect(outcome.outcome).toBe("done");
  expect(request).not.toHaveBeenCalled();
  expect(prompt(model, 2)).toContain("Helpers can only read");
});

it("starts no helper when the spend limit can't cover their first steps", async () => {
  const { deps, model, reply } = withHelpers([() => briefs("brief-a", "brief-b")], readThenAnswer);
  deps.billing.reserve
    .mockImplementationOnce((request) =>
      Promise.resolve({ id: reservationId.parse("first"), request }),
    )
    .mockRejectedValueOnce(new SpendLimitError("member"));
  await runMcpTask({ ...task, helpers: true }, deps);
  expect(model.doStreamCalls).toHaveLength(2);
  expect(prompt(model, 1)).toContain("enough budget left for helpers");
  expect(deps.callTool).not.toHaveBeenCalled();
  expect(reply.finish).toHaveBeenCalledWith("done");
});

it("limits the helpers in one task, also after an approval", async () => {
  const { deps, model } = withHelpers(
    [
      () => briefs("brief-a", "brief-b", "brief-c"),
      () => briefs("brief-d", "brief-e"),
      () => briefs("brief-f", "brief-g"),
      () => callTool(`${linear}/create_issue`),
      () => briefs("brief-h", "brief-i"),
    ],
    (brief) => textReply(`answer of ${brief}`),
  );
  deps.callTool.mockResolvedValue(approvalRequired);
  const request = vi.fn<ApprovalRequester["request"]>().mockResolvedValue(undefined);
  const input = { ...task, helpers: true };
  await runMcpTask(input, { ...deps, approvals: { request } });
  const refused = "This task can start 1 more helpers";
  expect(prompt(model, model.doStreamCalls.length - 1)).toContain(refused);
  const state = suspendedTask.parse(JSON.parse(JSON.stringify(request.mock.calls[0]?.[0].state)));
  expect(state.helpers).toBe(5);
  const before = model.doStreamCalls.length;
  await runMcpTask({ ...input, resume: { state, result: "Created." } }, deps);
  // The resumed task's two steps, and no helper.
  expect(model.doStreamCalls).toHaveLength(before + 2);
});

it("stops every helper with the task and settles their steps before it ends", async () => {
  const controller = new AbortController();
  let waiting = 0;
  const { deps, model } = withHelpers([() => briefs("brief-a", "brief-b")], () => {
    if (++waiting === 2)
      setTimeout(() => {
        controller.abort();
      }, 0);
    return Promise.resolve({ stream: new ReadableStream() });
  });
  deps.billing.settle.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 5)));
  await runMcpTask({ ...task, helpers: true, signal: controller.signal }, deps);
  expect(model.doStreamCalls).toHaveLength(3);
  expect(deps.billing.settle).toHaveBeenCalledTimes(3);
  const settled = deps.billing.settle.mock.settledResults.filter(
    ({ type }) => type === "fulfilled",
  );
  expect(settled).toHaveLength(3);
});

it("answers privately once a helper used a private connection", async () => {
  const { deps } = withHelpers([() => briefs("brief-a")], readThenAnswer);
  const catalog = task.catalog.map((entry) => ({ ...entry, private: true }));
  await runMcpTask({ ...task, catalog, helpers: true }, deps);
  expect(deps.chat.postPrivateMessage).toHaveBeenCalled();
  expect(deps.chat.openReplyStream).not.toHaveBeenCalled();
});
