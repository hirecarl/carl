import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { expect, it, vi } from "vitest";
import type { BillingGate } from "../billing.js";
import type { CodeWorkspace } from "../code-workspace.js";
import type { ModelKeyProvider } from "../model.js";
import {
  ProviderBusyError,
  createLogger,
  memberId,
  microUsd,
  noopTelemetry,
  orgId,
  reservationId,
  taskId,
  workspaceId,
} from "../index.js";
import { runCodeTask } from "./code-task.js";

const task = {
  id: taskId.parse("coding-task"),
  ref: { workspaceId: workspaceId.parse("team"), channelId: "channel", threadTs: "1.1" },
  memberId: memberId.parse("requester"),
  model: { id: "test-model", provider: "anthropic" },
  maxOutputTokens: 64,
  orgId: orgId.parse("coding-org"),
  reference: { owner: "acme", repo: "pilot" },
  text: "Update acme/pilot",
} satisfies Parameters<typeof runCodeTask>[0];
const modelHold = reservationId.parse("model-hold");
const usage = {
  inputTokens: { total: 9, noCache: 9, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 4, text: 4, reasoning: undefined },
};

function setup(model: MockLanguageModelV4) {
  const workspace = {
    start: vi.fn().mockResolvedValue(undefined),
    clone: vi.fn().mockResolvedValue("base"),
    run: vi.fn<CodeWorkspace["run"]>(),
    readFile: vi.fn(),
    readLines: vi.fn(),
    writeFile: vi.fn(),
    changedFiles: vi.fn(),
    readPullRequestTemplate: vi
      .fn<CodeWorkspace["readPullRequestTemplate"]>()
      .mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
  } satisfies CodeWorkspace;
  const billing = {
    reserve: vi.fn<BillingGate["reserve"]>().mockImplementation((request) =>
      Promise.resolve({
        id: request.kind === "model" ? modelHold : reservationId.parse("sandbox-hold"),
        request: { ...request, maxCost: microUsd(Math.ceil(request.maxCost * 1.1)) },
      }),
    ),
    settle: vi.fn<BillingGate["settle"]>().mockResolvedValue(undefined),
    release: vi.fn<BillingGate["release"]>().mockResolvedValue(undefined),
  };
  const deps = {
    chat: {
      fetchThread: vi.fn(),
      setStatus: vi.fn(),
      openReplyStream: vi.fn(),
      postMessage: vi.fn().mockResolvedValue("1.2"),
      updateMessage: vi.fn(),
    },
    host: {
      resolveRepoAccess: vi.fn().mockResolvedValue({ kind: "ok", installationId: 7 }),
      getRepo: vi.fn().mockResolvedValue({ defaultBranch: "main" }),
      mintReadToken: vi.fn().mockResolvedValue("fixture-read"),
      getIssue: vi.fn(),
      openPullRequest: vi.fn(),
    },
    workspace: () => workspace,
    verifyWorkspace: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    billing,
    deferStoppedCharge: vi.fn<() => Promise<void>>(),
    logger: createLogger(vi.fn()),
    telemetry: noopTelemetry,
    models: {
      resolve: vi.fn<ModelKeyProvider["resolve"]>().mockResolvedValue({ model, spec: task.model }),
    },
    quote: vi
      .fn<Parameters<typeof runCodeTask>[1]["quote"]>()
      .mockImplementation((_spec, input) => microUsd("usage" in input ? 10 : 30)),
    quoteSandbox: () => microUsd(1),
    installUrl: "https://github.com/apps/carl",
    clock: () => 0,
  };
  return deps;
}

it.each(["missing", "reported", "unpriced"])(
  "settles a failed provider stream with %s usage",
  async (usageState) => {
    const model = new MockLanguageModelV4({
      doStream: () =>
        Promise.resolve({
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              usageState !== "missing"
                ? {
                    type: "finish",
                    finishReason: { unified: "error", raw: "error" },
                    usage,
                  }
                : { type: "error", error: new Error("Provider stream failed") },
            ],
          }),
        }),
    });
    const deps = setup(model);
    if (usageState === "unpriced") {
      deps.quote.mockReturnValueOnce(microUsd(30)).mockImplementationOnce(() => {
        throw new Error("Invalid provider usage");
      });
    }
    await expect(runCodeTask(task, deps)).resolves.toEqual({ outcome: "failed" });
    // A stream that failed before any output or usage was never billed, so the hold is released.
    if (usageState === "missing") {
      expect(deps.billing.release).toHaveBeenCalledWith(modelHold);
      expect(deps.billing.settle).not.toHaveBeenCalledWith(modelHold, expect.anything());
    } else {
      expect(deps.billing.release).not.toHaveBeenCalled();
      // The tokens are kept even when the usage could not be priced.
      expect(deps.billing.settle).toHaveBeenCalledWith(
        modelHold,
        usageState === "reported" ? 10 : 30,
        { input: 9, output: 4 },
      );
    }
  },
);

it("retries a step after a provider error and charges only the attempt that answered", async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: () => {
      calls++;
      return Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            calls === 1
              ? { type: "error", error: new Error("Provider timed out") }
              : { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ],
        }),
      });
    },
  });
  const deps = setup(model);
  await expect(runCodeTask(task, deps)).resolves.toBeUndefined();
  expect(calls).toBe(2);
  expect(deps.billing.release).toHaveBeenCalledTimes(1);
  expect(deps.billing.settle).toHaveBeenCalledWith(modelHold, 10, { input: 9, output: 4 });
  expect(deps.billing.settle).not.toHaveBeenCalledWith(modelHold, 30, expect.anything());
});

it("settles the full hold when the task aborts during a provider request", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const model = new MockLanguageModelV4({
    doStream: () => {
      deadline.abort();
      return Promise.resolve({ stream: new ReadableStream() });
    },
  });
  const deps = setup(model);
  try {
    await expect(runCodeTask(task, deps)).resolves.toEqual({ outcome: "failed" });
    expect(deps.billing.release).not.toHaveBeenCalled();
    expect(deps.billing.settle).toHaveBeenCalledWith(modelHold, 30, undefined);
    expect(deps.chat.updateMessage).toHaveBeenLastCalledWith(
      task.ref,
      "1.2",
      expect.stringContaining("coding task limit"),
    );
  } finally {
    timeout.mockRestore();
  }
});

it("stops a pending test re-run at the task deadline", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const model = new MockLanguageModelV4({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            {
              type: "tool-call",
              toolCallId: "propose",
              toolName: "propose_pr",
              input: JSON.stringify({
                title: "Update the app",
                body: "",
                testCommand: "pnpm test",
              }),
            },
            { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
          ],
        }),
      }),
  });
  const deps = setup(model);
  const workspace = deps.workspace();
  workspace.run.mockImplementation((_command, _cwd, _timeout, signal) => {
    expect(signal).toBe(deadline.signal);
    deadline.abort();
    return new Promise(() => undefined);
  });
  try {
    await expect(runCodeTask(task, deps)).resolves.toEqual({ outcome: "failed" });
    expect(workspace.run).toHaveBeenCalledOnce();
    expect(workspace.changedFiles).not.toHaveBeenCalled();
    expect(workspace.destroy).toHaveBeenCalledOnce();
    expect(deps.billing.settle).toHaveBeenCalledWith(modelHold, 10, { input: 9, output: 4 });
  } finally {
    timeout.mockRestore();
  }
});

it.each([true, false])(
  "stops on request and settles the sandbox (model usage pending: %s)",
  async (pending) => {
    const stop = new AbortController();
    const model = new MockLanguageModelV4({
      doStream: () => {
        stop.abort();
        return Promise.resolve({ stream: new ReadableStream() });
      },
    });
    const deps = setup(model);
    if (pending) {
      deps.models.resolve.mockResolvedValue({
        model,
        spec: task.model,
        stoppedUsage: {
          observe: vi.fn(),
          resolve: () => Promise.resolve({ reference: "gen-code" }),
        },
      });
    }
    await expect(runCodeTask({ ...task, signal: stop.signal }, deps)).resolves.toBeUndefined();
    expect(deps.billing.release).not.toHaveBeenCalled();
    if (pending) {
      expect(deps.billing.settle).not.toHaveBeenCalledWith(modelHold, expect.anything());
      expect(deps.deferStoppedCharge).toHaveBeenCalledExactlyOnceWith({
        reservationId: modelHold,
        spec: task.model,
        reference: "gen-code",
        fallback: 30,
      });
    } else {
      expect(deps.billing.settle).toHaveBeenCalledWith(modelHold, 30);
    }
    expect(deps.billing.settle).toHaveBeenCalledWith(reservationId.parse("sandbox-hold"), 1);
    expect(deps.workspace().destroy).toHaveBeenCalledOnce();
    expect(deps.chat.updateMessage).toHaveBeenLastCalledWith(task.ref, "1.2", "Stopped.");
    expect(deps.chat.setStatus).toHaveBeenLastCalledWith(task.ref, "");
  },
);

it("says Carl is busy and releases the sandbox hold when no coding server is free", async () => {
  const model = new MockLanguageModelV4({ doStream: () => Promise.reject(new Error("unused")) });
  const deps = setup(model);
  const workspace = deps.workspace();
  workspace.start.mockRejectedValueOnce(new ProviderBusyError());
  await expect(runCodeTask(task, deps)).resolves.toEqual({ outcome: "failed" });
  expect(deps.billing.release).toHaveBeenCalledExactlyOnceWith(reservationId.parse("sandbox-hold"));
  expect(deps.billing.settle).not.toHaveBeenCalled();
  expect(model.doStreamCalls).toHaveLength(0);
  expect(deps.chat.updateMessage).toHaveBeenLastCalledWith(
    task.ref,
    "1.2",
    "Carl is busy right now, try again in a minute.",
  );
});
