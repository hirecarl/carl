import { withAbort } from "@carl/core";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { readProcess } from "./sandbox-output.js";

const idleTimeout = 10 * 60 * 1_000;
const execInput = z.object({
  argv: z.array(z.string()).min(1),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  unprivileged: z.boolean().default(false),
  stdin: z
    .string()
    .max(8 * 1024 * 1024)
    .optional(),
  /** Analysis runs start the container without internet access (ADR 0030). */
  internet: z.boolean().default(true),
  timeoutSec: z.int().min(1).max(300),
  maxOutputBytes: z
    .int()
    .min(1)
    .max(8 * 1024 * 1024),
});
const networkKey = "internet";
const session = ["python3", "-I", "/usr/local/lib/carl/run-session.py"];
// Native container exec user IDs alone leave capabilities intact on hosted instances.
const dropPrivileges = [
  "/usr/bin/setpriv",
  "--reuid=carl",
  "--regid=carl",
  "--init-groups",
  "--bounding-set=-all",
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "--no-new-privs",
  "--",
];

export class CodeSandbox extends DurableObject<Env> {
  private readonly commands = new Map<string, AbortController>();

  private get container() {
    if (!this.ctx.container) throw new Error("Code sandbox binding is missing.");
    return this.ctx.container;
  }

  async start({ internet = true }: { internet?: boolean } = {}) {
    const container = this.container;
    // Stored so the mode survives eviction of this object while the container keeps running.
    // Containers started before the mode was stored had internet access.
    if (
      container.running &&
      ((await this.ctx.storage.get<boolean>(networkKey)) ?? true) !== internet
    )
      await this.destroy();
    if (!container.running) {
      const image = container.images.coding;
      if (!image) throw new Error("Code sandbox image is missing.");
      await this.ctx.storage.put(networkKey, internet);
      container.start({ image, instance: "standard-1", enableInternet: internet });
    }
    await container.setInactivityTimeout(idleTimeout);
  }

  async exec(input: z.input<typeof execInput>, commandId?: string) {
    const options = execInput.parse(input);
    const abort = new AbortController();
    if (commandId) this.commands.set(commandId, abort);
    const timeout = setTimeout(
      () => {
        abort.abort(new Error("Code sandbox command timed out."));
      },
      (options.timeoutSec + 10) * 1_000,
    );
    try {
      return await withAbort(abort.signal, () => {
        const pending = this.runCommand(options, abort.signal);
        // A late exec handle still needs to be stopped after the RPC returns.
        this.ctx.waitUntil(
          pending.then(
            () => undefined,
            () => undefined,
          ),
        );
        return pending;
      });
    } finally {
      clearTimeout(timeout);
      if (commandId) this.commands.delete(commandId);
    }
  }

  cancelExec(commandId: string) {
    this.commands.get(commandId)?.abort(new Error("Code sandbox command cancelled."));
  }

  private async runCommand(options: z.output<typeof execInput>, signal: AbortSignal) {
    const { argv, cwd, env, unprivileged, stdin, timeoutSec, maxOutputBytes, internet } = options;
    await this.start({ internet });
    signal.throwIfAborted();
    const container = this.container;
    const inputStream = stdin === undefined ? undefined : new Response(stdin).body;
    const command = unprivileged ? [...dropPrivileges, ...argv] : argv;
    const process = await container.exec([...session, String(timeoutSec), ...command], {
      ...(cwd && { cwd }),
      env: { ...(unprivileged && { HOME: "/home/carl", GIT_OPTIONAL_LOCKS: "0" }), ...env },
      ...(inputStream && { stdin: inputStream }),
      stdout: "pipe",
      stderr: "pipe",
    });
    // SIGTERM asks the supervisor to kill the session, including background children.
    const stop = () => {
      process.kill(15);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      if (signal.aborted) stop();
      return await readProcess(process, maxOutputBytes, signal);
    } catch (error) {
      if (!signal.aborted) stop();
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  async destroy() {
    const container = this.container;
    if (container.running) {
      await withAbort(AbortSignal.timeout(10_000), () => container.destroy());
    }
  }
}
