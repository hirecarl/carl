import { ValidationError, taskId } from "@carl/core";
import type { CommandResult } from "@carl/core";
import { expect, it, vi } from "vitest";
import { analysisSandbox } from "../src/analysis-sandbox.js";
import type { CodeSandbox } from "../src/sandbox.js";

const request = {
  taskId: taskId.parse("Ev_analysis"),
  code: "print(1)",
  inputs: [{ name: "sales.csv", content: "week,revenue\n1,100\n" }],
  timeoutSec: 30,
};

function stub(result: CommandResult) {
  const exec = vi.fn<CodeSandbox["exec"]>().mockResolvedValue(result);
  const destroy = vi.fn<CodeSandbox["destroy"]>().mockResolvedValue(undefined);
  const cancelExec = vi.fn<CodeSandbox["cancelExec"]>();
  // Only the RPC methods analysisSandbox calls; their results are plain values here.
  const sandbox = { exec, destroy, cancelExec } as unknown as DurableObjectStub<CodeSandbox>;
  return { exec, destroy, sandbox };
}

const ok = (body: object): CommandResult => ({
  exitCode: 0,
  stdout: JSON.stringify(body),
  stderr: "",
  truncated: false,
});

it("runs the script unprivileged and offline, and decodes the output files", async () => {
  const { exec, destroy, sandbox } = stub(
    ok({
      exitCode: 1,
      stdout: "rows 1",
      stderr: "Traceback",
      truncated: false,
      files: [{ name: "chart.png", base64: btoa("\x89PNG") }],
      skipped: ["run.sh: .sh files are not attached"],
    }),
  );
  const analysis = analysisSandbox(sandbox);
  await expect(analysis.run(request)).resolves.toEqual({
    exitCode: 1,
    stdout: "rows 1",
    stderr: "Traceback",
    truncated: false,
    files: [{ name: "chart.png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
    skipped: ["run.sh: .sh files are not attached"],
  });
  expect(exec).toHaveBeenCalledExactlyOnceWith({
    argv: ["python3", "-I", "/usr/local/lib/carl/analysis.py"],
    unprivileged: true,
    internet: false,
    stdin: JSON.stringify({
      task: request.taskId,
      code: request.code,
      inputs: request.inputs,
      timeout: 30,
    }),
    timeoutSec: 45,
    maxOutputBytes: 8 * 1024 * 1024,
  });
  await analysis.dispose();
  expect(destroy).toHaveBeenCalledOnce();
});

it.each([
  [
    { exitCode: 2, stdout: "", stderr: "CARL_VALIDATION: Invalid input name.", truncated: false },
    "Invalid input name.",
  ],
  [{ exitCode: 0, stdout: "{", stderr: "", truncated: true }, "Carl couldn't run the code."],
  [
    { exitCode: 137, stdout: "", stderr: "Killed", truncated: false },
    "Carl couldn't run the code.",
  ],
])("turns a failed runner into a validation error (%#)", async (result, message) => {
  const { sandbox } = stub(result);
  await expect(analysisSandbox(sandbox).run(request)).rejects.toThrow(new ValidationError(message));
});

it("refuses a request too large for the sandbox before calling it", async () => {
  const { exec, sandbox } = stub(ok({}));
  const inputs = [{ name: "big.txt", content: "\u0001".repeat(1024 * 1024) }];
  await expect(analysisSandbox(sandbox).run({ ...request, inputs })).rejects.toThrow(
    "The code and inputs are too large to run.",
  );
  expect(exec).not.toHaveBeenCalled();
});

it("sends the brand kit to the script with the logo in base64", async () => {
  const { exec, sandbox } = stub(
    ok({ exitCode: 0, stdout: "", stderr: "", truncated: false, files: [], skipped: [] }),
  );
  await analysisSandbox(sandbox).run({
    ...request,
    brand: {
      colors: ["#112233"],
      font: "Inter",
      tone: "Warm.",
      logo: { type: "png", bytes: new Uint8Array([1, 2, 3]) },
    },
  });
  const stdin = exec.mock.calls[0]?.[0].stdin;
  expect(JSON.parse(typeof stdin === "string" ? stdin : "{}")).toMatchObject({
    brand: { colors: ["#112233"], font: "Inter", logo: { type: "png", base64: "AQID" } },
  });
});
