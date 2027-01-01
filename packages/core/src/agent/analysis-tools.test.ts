import { expect, it, vi } from "vitest";
import {
  Attachments,
  SpendLimitError,
  ValidationError,
  createLogger,
  memberId,
  microUsd,
  reservationId,
  taskId,
  workspaceId,
} from "../index.js";
import type { AnalysisResult, AnalysisSandbox, BrandKit, SpendRequest } from "../index.js";
import { analysisTools, taskAnalysis } from "./analysis-tools.js";

const task = {
  id: taskId.parse("task-1"),
  ref: { workspaceId: workspaceId.parse("workspace-1"), channelId: "C1", threadTs: "1.1" },
  memberId: memberId.parse("member"),
};
const id = reservationId.parse("reserve-1");
const bytes = (size: number) => new Uint8Array(size).fill(1);
const ran = (overrides: Partial<AnalysisResult> = {}): AnalysisResult => ({
  exitCode: 0,
  stdout: "mean 120",
  stderr: "",
  truncated: false,
  files: [{ name: "chart.png", bytes: bytes(10) }],
  skipped: [],
  ...overrides,
});

function setup(
  options: {
    now?: number;
    deadline?: number;
    readResult?: boolean;
    loadBrand?: () => Promise<BrandKit | undefined>;
  } = {},
) {
  let now = options.now ?? 0;
  const sandbox = {
    run: vi.fn<AnalysisSandbox["run"]>(() => {
      now += 4_500;
      return Promise.resolve(ran());
    }),
    dispose: vi.fn<AnalysisSandbox["dispose"]>().mockResolvedValue(undefined),
  };
  const billing = {
    reserve: vi.fn((request: SpendRequest) => Promise.resolve({ id, request })),
    settle: vi.fn().mockResolvedValue(undefined),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const quote = vi.fn((seconds: number) => microUsd(seconds * 10));
  const attachments = new Attachments();
  const log = vi.fn();
  const analysis = analysisTools({
    services: { sandbox, quote },
    attachments,
    task,
    billing,
    clock: () => now,
    logger: createLogger(log),
    deadline: options.deadline ?? 180_000,
    loadBrand: options.loadBrand,
    signal: new AbortController().signal,
    ...(options.readResult === false
      ? {}
      : {
          readResult: (handle: string) =>
            Promise.resolve(handle === "r_aaaaaaaaaa" ? "week,revenue\n1,100\n" : undefined),
        }),
  });
  const run = async (input: Record<string, unknown>) => {
    const output = await analysis.tools.run_python.execute(
      { code: "print(1)", inputs: [], timeoutSec: 60, ...input },
      { toolCallId: "t1", messages: [], context: {} },
    );
    if (!("content" in output)) throw new Error("Expected a tool result");
    return output;
  };
  return { analysis, sandbox, billing, quote, attachments, run, log };
}

it("tells the model how to write a PDF report for attachment", () => {
  const { analysis } = setup();
  const description = analysis.tools.run_python.description;
  expect(description).toContain("PDF report");
  expect(description).toContain("from carl_report import Report");
  expect(description).toContain("report.save('out/report.pdf')");
});

it("names the Office helpers and keeps the definition small", () => {
  const { analysis } = setup();
  const { description } = analysis.tools.run_python;
  for (const name of ["docx", "pptx", "carl_docx", "carl_deck", "carl_edit", "carl_check"])
    expect(description).toContain(name);
  const { estimate } = taskAnalysis(
    {
      analysis: { sandbox: { run: vi.fn(), dispose: vi.fn() }, quote: () => microUsd(1) },
      billing: { reserve: vi.fn(), settle: vi.fn(), release: vi.fn() },
      clock: () => 0,
      logger: createLogger(vi.fn()),
    },
    {
      attachments: new Attachments(),
      task,
      deadline: 1,
      signal: new AbortController().signal,
    },
  );
  expect(new TextEncoder().encode(estimate).byteLength).toBeLessThan(2_800);
});

it("runs code with content and handle inputs, bills the run and attaches its files", async () => {
  const { sandbox, billing, attachments, run } = setup();
  const result = await run({
    inputs: [
      { name: "notes.txt", content: "hello" },
      { name: "../sales.csv", result: "r_aaaaaaaaaa" },
    ],
  });
  expect(sandbox.run).toHaveBeenCalledExactlyOnceWith(
    {
      taskId: task.id,
      code: "print(1)",
      inputs: [
        { name: "notes.txt", content: "hello" },
        { name: "sales.csv", content: "week,revenue\n1,100\n" },
      ],
      timeoutSec: 60,
    },
    expect.any(AbortSignal),
  );
  expect(billing.reserve).toHaveBeenCalledExactlyOnceWith({
    workspaceId: task.ref.workspaceId,
    memberId: task.memberId,
    taskId: task.id,
    kind: "sandbox",
    maxCost: microUsd(900),
  });
  // 4.5 seconds rounds up to 5.
  expect(billing.settle).toHaveBeenCalledExactlyOnceWith(id, microUsd(50));
  expect(attachments.files).toEqual([
    { filename: "chart.png", title: "chart.png", bytes: bytes(10) },
  ]);
  expect(result.untrusted).toBe(true);
  expect(result.content).toContain("Exit code: 0\nAttached to the reply: chart.png");
  expect(result.content).toContain("stdout:\nmean 120");
});

it.each([
  [{ inputs: [{ name: "a.csv", result: "r_bbbbbbbbbb" }] }, "no stored result r_bbbbbbbbbb"],
  [
    {
      inputs: [
        { name: "a.csv", content: "1" },
        { name: "a.csv", content: "2" },
      ],
    },
    "Two inputs are named a.csv",
  ],
  [{ inputs: [{ name: "big.txt", content: "x".repeat(1024 * 1024 + 1) }] }, "up to 1 MiB"],
])("refuses inputs it can't pass before reserving (%#)", async (input, message) => {
  const { sandbox, billing, run } = setup();
  expect((await run(input)).content).toContain(message);
  expect(billing.reserve).not.toHaveBeenCalled();
  expect(sandbox.run).not.toHaveBeenCalled();
});

it("refuses handles when the task has no result store", async () => {
  const { run } = setup({ readResult: false });
  const result = await run({ inputs: [{ name: "a.csv", result: "r_aaaaaaaaaa" }] });
  expect(result.content).toBe("This reply has no stored results to pass by handle.");
});

it("clamps the timeout to the task's remaining time and refuses when too little is left", async () => {
  const clamped = setup({ now: 100_000, deadline: 145_000 });
  await clamped.run({ timeoutSec: 120 });
  expect(clamped.sandbox.run).toHaveBeenCalledWith(
    expect.objectContaining({ timeoutSec: 30 }),
    expect.any(AbortSignal),
  );
  expect(clamped.quote).toHaveBeenCalledWith(60);

  const late = setup({ now: 100_000, deadline: 119_000 });
  expect((await late.run({})).content).toBe(
    "Carl has too little time left in this reply to run code.",
  );
  expect(late.billing.reserve).not.toHaveBeenCalled();
});

it("reports output files beyond the attachment limits", async () => {
  const { sandbox, attachments, run } = setup();
  sandbox.run.mockResolvedValueOnce(
    ran({
      files: [
        { name: "big.pdf", bytes: bytes(4 * 1024 * 1024 + 1) },
        ...Array.from({ length: 6 }, (_, index) => ({
          name: `chart-${String(index)}.png`,
          bytes: bytes(10),
        })),
      ],
      skipped: ["run.sh: .sh files are not attached"],
    }),
  );
  const { content } = await run({});
  expect(attachments.files.map(({ filename }) => filename)).toEqual([
    "chart-0.png",
    "chart-1.png",
    "chart-2.png",
    "chart-3.png",
    "chart-4.png",
  ]);
  expect(content).toContain(
    "Not attached: run.sh: .sh files are not attached; big.pdf: big.pdf is larger than 4 MiB.; chart-5.png: Carl can attach up to 5 files per reply.",
  );
});

it("keeps the total attachment size within 4 MiB", () => {
  const attachments = new Attachments();
  const file = (name: string) => ({ filename: name, title: name, bytes: bytes(1024 * 1024) });
  for (const name of ["a", "b", "c", "d"]) expect(attachments.add(file(name))).toBeUndefined();
  expect(attachments.add({ filename: "e", title: "e", bytes: bytes(1) })).toBe(
    "Carl can attach up to 4 MiB of files per reply.",
  );
  expect(new Attachments().add({ filename: "empty", title: "empty", bytes: bytes(0) })).toBe(
    "empty is empty.",
  );
});

it("returns sandbox validation errors to the model and still bills the time", async () => {
  const { sandbox, billing, run, log } = setup();
  sandbox.run.mockRejectedValueOnce(new ValidationError("Invalid input name."));
  expect((await run({})).content).toBe("Invalid input name.");
  sandbox.run.mockRejectedValueOnce(new Error("container secret detail"));
  expect((await run({})).content).toBe("Carl couldn't run the code.");
  expect(billing.settle).toHaveBeenCalledTimes(2);
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining("secret detail"));
});

it("stops on a spend limit and keeps the error for the task loop", async () => {
  const { analysis, sandbox, billing, run } = setup();
  const limit = new SpendLimitError("member");
  billing.reserve.mockRejectedValueOnce(limit);
  await expect(run({})).rejects.toBe(limit);
  expect(() => {
    analysis.throwIfStopped();
  }).toThrow(limit);
  expect((await run({})).content).toBe("Carl stopped running code in this reply.");
  expect(sandbox.run).not.toHaveBeenCalled();
  expect(billing.settle).not.toHaveBeenCalled();
});

it("releases the reservation when the run never starts", async () => {
  const stop = new AbortController();
  const { billing, sandbox } = setup();
  const analysis = analysisTools({
    services: { sandbox, quote: () => microUsd(1) },
    attachments: new Attachments(),
    task,
    billing: {
      ...billing,
      reserve: (request) => {
        stop.abort();
        return Promise.resolve({ id, request });
      },
    },
    clock: () => 0,
    logger: createLogger(vi.fn()),
    deadline: 180_000,
    signal: stop.signal,
  });
  await expect(
    analysis.tools.run_python.execute(
      { code: "1", inputs: [], timeoutSec: 5 },
      { toolCallId: "t", messages: [], context: {} },
    ),
  ).rejects.toThrow();
  expect(billing.release).toHaveBeenCalledExactlyOnceWith(id);
  expect(sandbox.run).not.toHaveBeenCalled();
});

it("disposes the container once, only after a run, and never fails the task", async () => {
  const { analysis, sandbox, run } = setup();
  await analysis.dispose();
  expect(sandbox.dispose).not.toHaveBeenCalled();
  await run({});
  sandbox.dispose.mockRejectedValueOnce(new Error("gone"));
  await analysis.dispose();
  await analysis.dispose();
  expect(sandbox.dispose).toHaveBeenCalledOnce();
});

it("offers no tool without a sandbox, only the deployment's how-to-enable sentence", () => {
  const deps = {
    billing: setup().billing,
    clock: () => 0,
    logger: createLogger(vi.fn()),
    analysisUnavailable: "Running code is off.",
  };
  const options = {
    attachments: new Attachments(),
    task,
    deadline: 0,
    signal: new AbortController().signal,
  };
  const off = taskAnalysis(deps, options);
  expect(off.tools).toEqual({});
  expect(off.instructions).toEqual(["Running code is off."]);
  const { sandbox, quote } = setup();
  const on = taskAnalysis({ ...deps, analysis: { sandbox, quote } }, options);
  expect(Object.keys(on.tools)).toEqual(["run_python"]);
  expect(on.instructions[0]).toContain("call run_python");
});

const kit: BrandKit = { colors: ["#112233"], font: "Inter", tone: "Plain and warm." };

it("reads the brand kit only when code runs, and adds nothing to the tool's description", async () => {
  const loadBrand = vi.fn(() => Promise.resolve(kit));
  const { analysis, sandbox, run } = setup({ loadBrand });
  expect(loadBrand).not.toHaveBeenCalled();
  expect(analysis.tools.run_python.description).not.toContain("#112233");

  // Arithmetic makes no file, so the model hears nothing about the brand.
  expect((await run({ code: "print(2 + 2)" })).content).toContain("mean 120");
  expect(sandbox.run).toHaveBeenCalledOnce();
});

it("gives the brand note once, before the first file, then passes the kit to the sandbox", async () => {
  const loadBrand = vi.fn(() => Promise.resolve(kit));
  const { analysis, sandbox, billing } = setup({ loadBrand });
  const execute = () =>
    analysis.tools.run_python.execute(
      { code: "fig.savefig('out/chart.png')", inputs: [], timeoutSec: 60 },
      { toolCallId: "t1", messages: [], context: {} },
    );
  const first = await execute();
  expect(first).toMatchObject({ note: expect.stringContaining("Plain and warm.") as unknown });
  expect(sandbox.run).not.toHaveBeenCalled();
  expect(billing.reserve).not.toHaveBeenCalled();

  await execute();
  expect(sandbox.run).toHaveBeenCalledWith(
    expect.objectContaining({ brand: kit }),
    expect.anything(),
  );
  expect(loadBrand).toHaveBeenCalledOnce();
});

it("makes the file without a brand when the kit cannot be read", async () => {
  const { sandbox, run, log } = setup({ loadBrand: () => Promise.reject(new Error("down")) });
  await run({ code: "open('out/a.txt', 'w')" });
  expect(sandbox.run).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalled();
});
