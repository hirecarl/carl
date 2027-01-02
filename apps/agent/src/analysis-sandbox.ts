import { base64 } from "./workspace-brand.js";
import { ValidationError } from "@carl/core";
import type { AnalysisSandbox, BrandKit } from "@carl/core";
import { z } from "zod";
import { sandboxExec } from "./code-workspace.js";
import type { CodeSandbox } from "./sandbox.js";

const script = "/usr/local/lib/carl/analysis.py";
/** Setup, input writes and output collection, on top of the script's own timeout. */
const overheadSec = 15;
const maxRequestBytes = 4 * 1024 * 1024;
// Up to 4 MiB of files in base64 plus two 16 KiB output tails.
const maxOutputBytes = 8 * 1024 * 1024;
const encoder = new TextEncoder();

const result = z.object({
  exitCode: z.int(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  files: z.array(z.object({ name: z.string().min(1).max(255), base64: z.base64() })).max(5),
  skipped: z.array(z.string().max(512)).max(100),
});

function sandboxBrand({ colors, font, logo }: BrandKit) {
  return {
    colors,
    font,
    ...(logo && {
      logo: {
        type: logo.type,
        base64: base64(logo.bytes),
      },
    }),
  };
}

/** run_python on the thread's CodeSandbox, with the container's internet access off. */
export function analysisSandbox(sandbox: DurableObjectStub<CodeSandbox>): AnalysisSandbox {
  return {
    async run({ taskId, code, inputs, timeoutSec, brand }, signal) {
      const stdin = JSON.stringify({
        task: taskId,
        code,
        inputs,
        timeout: timeoutSec,
        ...(brand && { brand: sandboxBrand(brand) }),
      });
      if (encoder.encode(stdin).byteLength > maxRequestBytes)
        throw new ValidationError("The code and inputs are too large to run.");
      const output = await sandboxExec(
        sandbox,
        {
          argv: ["python3", "-I", script],
          unprivileged: true,
          internet: false,
          stdin,
          timeoutSec: timeoutSec + overheadSec,
          maxOutputBytes,
        },
        signal,
      );
      if (output.exitCode !== 0 || output.truncated) {
        const validation = /^CARL_VALIDATION: (.+)$/m.exec(output.stderr)?.[1];
        throw new ValidationError(validation ?? "Carl couldn't run the code.");
      }
      const parsed = result.parse(JSON.parse(output.stdout));
      return {
        ...parsed,
        files: parsed.files.map(({ name, base64 }) => ({
          name,
          bytes: Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
        })),
      };
    },
    dispose: () => sandbox.destroy(),
  };
}
