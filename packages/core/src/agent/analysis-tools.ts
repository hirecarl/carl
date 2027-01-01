import { tool } from "ai";
import { z } from "zod";
import { withAbort } from "../abort.js";
import { brandNote } from "../brand.js";
import type { BrandKit } from "../brand.js";
import type { AnalysisInput, AnalysisServices } from "../analysis.js";
import type { BillingGate } from "../billing.js";
import { CarlError, ValidationError } from "../errors.js";
import { safeName } from "../files/csv.js";
import type { Logger } from "../log.js";
import type { Attachments } from "./file-tools.js";
import { untrusted, upstreamFields } from "./task-helpers.js";
import type { TaskDependencies, TaskInput } from "./task.js";

const mib = 1024 * 1024;
export const analysisLimits = {
  code: 64 * 1024,
  inputs: 10,
  inputBytes: mib,
  defaultSeconds: 60,
  maxSeconds: 120,
  /** Reserved on top of the run's own timeout for container start, setup and collection. */
  overheadSeconds: 30,
  /** A run needs at least this much of the task's time, after the teardown margin. */
  minSeconds: 5,
  marginSeconds: 15,
};

// Every request carries this text, so it names the helpers and leaves details to their errors.
const description = [
  "Run Python 3 with pandas, numpy, matplotlib (Agg), openpyxl and ReportLab, without network access. Inputs go in ./in/. Carl attaches files from ./out/ (png, jpg, svg, pdf, docx, pptx, xlsx, csv, txt, json or md, up to 4 MiB each). Print a short summary to stdout. Files in the working directory last until the reply ends.",
  "PDF report: `from carl_report import Report`; `report = Report(title)`; heading(text), paragraph(text), table(dataframe_or_rows) (first row is the header), figure(matplotlib_fig), then `report.save('out/report.pdf')`.",
  "Word: `from carl_docx import Document`; Document(title, header=None, footer=None); heading, paragraph, bullets(items), table, image(fig), save(path ending .docx or .pdf).",
  "Slides: `from carl_deck import Deck`; Deck(title, subtitle=None); section(title), bullets(title, items), table(title, data), chart(title, categories, {name: values}, kind='bar'|'hbar'|'line'|'pie'), image(title, fig), two_columns(title, left, right); save(.pptx or .pdf).",
  "Edit a file and keep its formatting with carl_edit: replace_text(src, dst, {old: new}) and fill(src, dst, {name: value}) for {{name}} in docx or pptx; set_cells(src, dst, {'Sheet!B2': value or '=formula'}) for xlsx; form_fields(src) and fill_form(src, dst, {name: value}) for PDF forms.",
  "`from carl_check import check`; check(path) renders a docx, pptx or pdf and lists blank pages, overflow and unfilled placeholders. Run it on documents and decks, and fix what it reports.",
].join("\n");
const analysisInstruction =
  "To compute or chart, or to make or edit a spreadsheet, Word document, slide deck or PDF, call run_python. Pass data from call_tool results as inputs by handle, or small data as content; the code has no network.";

const inputFile = z
  .object({
    name: z.string().min(1).max(120),
    content: z.string().optional(),
    result: z
      .string()
      .regex(/^r_[a-z2-7]{10}$/)
      .optional()
      .describe("A result handle from call_tool, written to the file in full."),
  })
  .refine((input) => (input.content === undefined) !== (input.result === undefined), {
    error: "Give exactly one of content or result.",
  });
const inputSchema = z.object({
  code: z.string().min(1).max(analysisLimits.code),
  inputs: z.array(inputFile).max(analysisLimits.inputs).default([]),
  timeoutSec: z.int().min(1).max(analysisLimits.maxSeconds).default(analysisLimits.defaultSeconds),
});

const analysisToolEstimate = JSON.stringify({
  name: "run_python",
  description,
  schema: z.toJSONSchema(inputSchema, { io: "input" }),
});

interface AnalysisToolOptions {
  readonly services: AnalysisServices;
  readonly attachments: Attachments;
  readonly task: Pick<TaskInput, "id" | "ref" | "memberId">;
  readonly billing: BillingGate;
  readonly clock: () => number;
  readonly logger: Logger;
  /** Read before every run: opening a browser moves it. */
  readonly deadline: number;
  readonly signal: AbortSignal;
  /** The workspace's brand kit, read when the task first runs code. */
  readonly loadBrand?: (() => Promise<BrandKit | undefined>) | undefined;
  /** The full text of a stored tool result, or undefined when the handle is unknown. */
  readonly readResult?: (handle: string) => Promise<string | undefined>;
}

const encoder = new TextEncoder();
const makesFile = /\bout\/|\bcarl_(report|docx|deck)\b|savefig/;

/**
 * The run_python tool. Policy is Auto (ADR 0030): the container has no network and no
 * secrets, and its only output is this reply, so a run cannot write anywhere else.
 */
export function analysisTools(options: AnalysisToolOptions) {
  const { services, attachments, task, billing, clock, logger } = options;
  let used = false;
  let stopped: Error | undefined;
  let previous = Promise.resolve();
  let kit: Promise<BrandKit | undefined> | undefined;
  let noted = false;

  function brand() {
    // A file without the brand beats no file.
    kit ??= Promise.resolve(options.loadBrand?.()).catch((error: unknown) => {
      logger.warn("analysis.brand.failed", { taskId: task.id, ...upstreamFields(error) });
      return undefined;
    });
    return kit;
  }

  async function readInputs(
    inputs: z.output<typeof inputSchema>["inputs"],
  ): Promise<AnalysisInput[] | string> {
    const files: AnalysisInput[] = [];
    const names = new Set<string>();
    let bytes = 0;
    for (const input of inputs) {
      const name = safeName(input.name, `input-${String(files.length + 1)}.txt`);
      if (names.has(name)) return `Two inputs are named ${name}. Give each input its own name.`;
      names.add(name);
      let content = input.content;
      if (input.result !== undefined) {
        if (!options.readResult) return "This reply has no stored results to pass by handle.";
        content = await options.readResult(input.result);
        if (content === undefined)
          return `Carl has no stored result ${input.result} in this task, or it is larger than 1 MiB.`;
      }
      bytes += encoder.encode(content ?? "").byteLength;
      if (bytes > analysisLimits.inputBytes) return "Inputs can be up to 1 MiB in total.";
      files.push({ name, content: content ?? "" });
    }
    return files;
  }

  async function run(input: z.output<typeof inputSchema>, signal: AbortSignal) {
    const remaining =
      Math.floor((options.deadline - clock()) / 1_000) - analysisLimits.marginSeconds;
    if (remaining < analysisLimits.minSeconds)
      return "Carl has too little time left in this reply to run code.";
    const seconds = Math.min(input.timeoutSec, remaining);
    const inputs = await readInputs(input.inputs);
    if (typeof inputs === "string") return inputs;
    const cap = seconds + analysisLimits.overheadSeconds;
    const branded = await brand();
    let reservation;
    try {
      reservation = await billing.reserve({
        workspaceId: task.ref.workspaceId,
        memberId: task.memberId,
        taskId: task.id,
        kind: "sandbox",
        maxCost: services.quote(cap),
      });
    } catch (error) {
      // A spend limit ends the task; a thrown tool error alone would only reach the model.
      stopped = error instanceof Error ? error : new Error("Sandbox reservation failed");
      throw stopped;
    }
    let started: number | undefined;
    let result;
    try {
      signal.throwIfAborted();
      used = true;
      started = clock();
      result = await withAbort(signal, () =>
        services.sandbox.run(
          { taskId: task.id, code: input.code, inputs, timeoutSec: seconds, brand: branded },
          signal,
        ),
      );
    } catch (error) {
      if (signal.aborted) throw error;
      logger.warn("analysis.run.failed", { taskId: task.id, ...upstreamFields(error) });
      return error instanceof ValidationError ? error.message : "Carl couldn't run the code.";
    } finally {
      if (started === undefined) await billing.release(reservation.id);
      else {
        const elapsed = Math.max(1, Math.ceil((clock() - started) / 1_000));
        await billing.settle(reservation.id, services.quote(Math.min(cap, elapsed)));
      }
    }
    const attached: string[] = [];
    const skipped = [...result.skipped];
    for (const file of result.files) {
      const filename = safeName(file.name, "output");
      const refused = attachments.add({ filename, title: filename, bytes: file.bytes });
      if (refused) skipped.push(`${filename}: ${refused}`);
      else attached.push(filename);
    }
    logger.info("analysis.run.finished", {
      taskId: task.id,
      exitCode: result.exitCode,
      files: attached.length,
      skipped: skipped.length,
    });
    return [
      `Exit code: ${String(result.exitCode)}${result.truncated ? " (output truncated)" : ""}`,
      `Attached to the reply: ${attached.join(", ") || "none"}`,
      ...(skipped.length ? [`Not attached: ${skipped.join("; ")}`] : []),
      `stdout:\n${result.stdout}`,
      `stderr:\n${result.stderr}`,
    ].join("\n");
  }

  const tools = {
    run_python: tool({
      description,
      inputSchema,
      execute: (input, { abortSignal }) => {
        const signal = abortSignal
          ? AbortSignal.any([options.signal, abortSignal])
          : options.signal;
        // Runs share the task's working directory, so they go one at a time.
        const pending = previous.then(async () => {
          signal.throwIfAborted();
          if (stopped !== undefined) return untrusted("Carl stopped running code in this reply.");
          // Once, and only when the code makes a file: the tone note is Carl's own text.
          const found = !noted && makesFile.test(input.code) ? await brand() : undefined;
          if (found) {
            noted = true;
            return { note: brandNote(found) };
          }
          return untrusted(await run(input, signal));
        });
        previous = pending.then(
          () => undefined,
          () => undefined,
        );
        return pending;
      },
    }),
  };

  return {
    tools,
    /** Rethrows a spend limit hit by a run, so the task stops with the limit message. */
    throwIfStopped() {
      if (stopped !== undefined) throw stopped;
    },
    /** Stops the container if this task used it. Never fails the reply. */
    async dispose() {
      if (!used) return;
      used = false;
      try {
        await services.sandbox.dispose();
      } catch (error) {
        logger.warn("analysis.dispose.failed", {
          taskId: task.id,
          code: error instanceof CarlError ? error.code : "upstream",
        });
      }
    },
  };
}

/**
 * run_python for one task when the deployment has the sandbox. Otherwise no tool, and the
 * model gets the deployment's sentence on how to turn code runs on.
 */
export function taskAnalysis(
  deps: Pick<
    TaskDependencies,
    "analysis" | "analysisUnavailable" | "billing" | "clock" | "logger" | "brand"
  >,
  options: Omit<AnalysisToolOptions, "services" | "billing" | "clock" | "logger">,
) {
  const { analysis, analysisUnavailable, billing, clock, logger, brand } = deps;
  if (!analysis) {
    return {
      tools: {},
      estimate: "",
      instructions: analysisUnavailable ? [analysisUnavailable] : [],
      throwIfStopped: () => undefined,
      dispose: () => Promise.resolve(),
    };
  }
  const run = analysisTools({
    ...options,
    services: analysis,
    loadBrand: brand,
    billing,
    clock,
    logger,
    get deadline() {
      return options.deadline;
    },
  });
  return { ...run, estimate: analysisToolEstimate, instructions: [analysisInstruction] };
}
