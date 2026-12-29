import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { expect, it, vi } from "vitest";
import {
  createLogger,
  memberId,
  microUsd,
  noopTelemetry,
  reservationId,
  taskId,
} from "../index.js";
import { workspaceId } from "../index.js";
import { compactInput, searchDescription } from "../mcp/tool-search.js";
import { bigResult, toolSpecs } from "./fixtures/token-budget.js";
import { runMcpTask } from "./mcp-task.js";
import { MemoryResultStore } from "./task-results.js";

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

const linear = "c_aaaaaaaa";
const member = memberId.parse("member");
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const done = () => Promise.resolve("Done.");
const task = {
  id: taskId.parse("budget-task"),
  ref: { workspaceId: workspaceId.parse("team"), channelId: "channel", threadTs: "1.1" },
  memberId: member,
  actor: { memberId: member },
  model: { provider: "anthropic", id: "test-model" },
  maxOutputTokens: 64,
  text: "What are the open Linear issues?",
  catalog: [{ connectionId: linear, name: "Linear", summary: "look up issues", private: false }],
  privateReply: false,
  // Carl's command tools are always offered, as in a real task.
  commands: {
    connect: done,
    listConnections: done,
    manageConnection: done,
    setToolAccess: done,
    createSchedule: done,
    listSchedules: done,
    manageSchedule: done,
    listScheduleRuns: done,
    scheduleWebhook: done,
    remember: done,
    listMemory: done,
    editMemory: done,
    deleteMemory: done,
    changeSkill: done,
  },
} satisfies Parameters<typeof runMcpTask>[0];

const stream = (parts: StreamPart[], reason: "tool-calls" | "stop") =>
  Promise.resolve({
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] } satisfies StreamPart,
        ...parts,
        {
          type: "finish",
          finishReason: { unified: reason, raw: reason },
          usage,
        } satisfies StreamPart,
      ],
    }),
  });
const toolCall = (toolName: string, input: object) =>
  stream(
    [{ type: "tool-call", toolCallId: toolName, toolName, input: JSON.stringify(input) }],
    "tool-calls",
  );
const steps = [
  () => toolCall("search_tools", { query: "open issues", connection: "Linear" }),
  () => toolCall("call_tool", { name: `${linear}/list_issues`, arguments: { query: "open" } }),
  () => toolCall("call_tool", { name: `${linear}/get_issue`, arguments: { query: "ENG-1000" } }),
  () =>
    stream(
      [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "ENG-1000 and ENG-1001 are open." },
        { type: "text-end", id: "t" },
      ],
      "stop",
    ),
];

const encoder = new TextEncoder();

function commonPrefix(a: Uint8Array, b: Uint8Array) {
  const length = Math.min(a.length, b.length);
  let at = 0;
  while (at < length && a[at] === b[at]) at++;
  return at;
}

/** Each step's request bytes, estimated tokens and bytes shared with the previous request. */
async function measure(toolCount: number, handles: boolean) {
  const requests: Uint8Array[] = [];
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: (options) => {
      requests.push(
        encoder.encode(JSON.stringify({ tools: options.tools, prompt: options.prompt })),
      );
      const next = steps[step++];
      if (!next) throw new Error("Unexpected model step");
      return next();
    },
  });
  const matches = toolSpecs(toolCount, linear, "Linear")
    .slice(0, 5)
    .map((spec) => ({
      name: `${spec.connectionId}/${spec.name}`,
      connection: spec.connectionName,
      description: searchDescription(spec.description),
      input: compactInput(JSON.stringify(spec.inputSchema)),
    }));
  const reply = { append: vi.fn(), finish: vi.fn(), fail: vi.fn() };
  await runMcpTask(task, {
    models: { resolve: () => Promise.resolve({ model, spec: task.model }) },
    billing: {
      reserve: (request) => Promise.resolve({ id: reservationId.parse("hold"), request }),
      settle: () => Promise.resolve(),
      release: () => Promise.resolve(),
    },
    deferStoppedCharge: () => Promise.resolve(),
    chat: {
      fetchThread: () => Promise.resolve([{ role: "user" as const, text: task.text }]),
      setStatus: () => Promise.resolve(),
      postMessage: () => Promise.resolve("1.2"),
      postPrivateMessage: () => Promise.resolve(),
      updateMessage: () => Promise.resolve(),
      openReplyStream: () => Promise.resolve(reply),
    },
    callTool: () => Promise.resolve({ ok: true, text: bigResult }),
    searchTools: () => Promise.resolve({ ok: true, matches }),
    quote: () => microUsd(1),
    clock: () => 0,
    logger: createLogger(() => undefined),
    telemetry: noopTelemetry,
    ...(handles ? { results: new MemoryResultStore() } : {}),
  });
  expect(reply.finish).toHaveBeenCalledWith("ENG-1000 and ENG-1001 are open.");
  return requests.map((request, index) => ({
    step: index + 1,
    bytes: request.byteLength,
    tokens: Math.round(request.byteLength / 3.5),
    prefixSame: index ? commonPrefix(request, requests[index - 1] ?? new Uint8Array()) : 0,
  }));
}

const total = (rows: { bytes: number }[]) => rows.reduce((sum, { bytes }) => sum + bytes, 0);

it("measures each step's request with and without result handles", async () => {
  const runs = {
    five: { inline: await measure(5, false), handles: await measure(5, true) },
    three00: { inline: await measure(300, false), handles: await measure(300, true) },
  };
  expect(runs.five.inline).toHaveLength(4);
  // Handles are random but the same length, so totals match.
  expect(total(runs.five.handles)).toBe(total(runs.three00.handles));
  expect(total(runs.five.inline)).toBe(total(runs.three00.inline));
  expect(total(runs.five.handles)).toBeLessThan(total(runs.five.inline) * 0.75);
  for (const { handles } of Object.values(runs))
    for (const row of handles.slice(1)) expect(row.prefixSame).toBeGreaterThan(0);

  if (process.env.CARL_PRINT_BUDGET === "1") {
    const lines = [];
    for (const [tools, { inline, handles }] of [
      ["5", runs.five],
      ["300", runs.three00],
    ] as const) {
      lines.push(
        `\n${tools} tools (tokens = bytes / 3.5; cacheable = bytes identical to the previous request's prefix)`,
        "| Step | PR 2 bytes | PR 2 tokens | PR 2 cacheable | PR 3 bytes | PR 3 tokens | PR 3 cacheable |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      );
      for (const [index, before] of inline.entries()) {
        const after = handles[index];
        const cells = [before.step, before.bytes, before.tokens, before.prefixSame];
        if (after) cells.push(after.bytes, after.tokens, after.prefixSame);
        lines.push(`| ${cells.map(String).join(" | ")} |`);
      }
      const sum = (rows: typeof inline) =>
        `${String(total(rows))} bytes (~${String(Math.round(total(rows) / 3.5))} tokens)`;
      lines.push(`Total: PR 2 ${sum(inline)}, PR 3 ${sum(handles)}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  }
});
