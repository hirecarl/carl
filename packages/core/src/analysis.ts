import type { CommandResult } from "./code-workspace.js";
import type { TaskId } from "./ids.js";
import type { MicroUsd } from "./money.js";

/** A file written to the run's `in/` directory. */
export type AnalysisInput = { readonly name: string } & (
  { readonly content: string } | { readonly base64: string; readonly content?: never }
);

export interface AnalysisFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface AnalysisRequest {
  readonly taskId: TaskId;
  readonly code: string;
  readonly inputs: readonly AnalysisInput[];
  readonly timeoutSec: number;
}

export interface AnalysisResult extends CommandResult {
  /** Files the code wrote to `out/` that passed the sandbox's type and size checks. */
  readonly files: readonly AnalysisFile[];
  /** Output files the sandbox refused, each with the reason. */
  readonly skipped: readonly string[];
}

/** Runs Python for analysis in an isolated container with no network (ADR 0030). */
export interface AnalysisSandbox {
  run(request: AnalysisRequest, signal?: AbortSignal): Promise<AnalysisResult>;
  /** Stops the container and deletes its disk. Called when a task that used it ends. */
  dispose(): Promise<void>;
}

export interface AnalysisServices {
  readonly sandbox: AnalysisSandbox;
  /** The sandbox cost of this many seconds, at the instance rate. */
  readonly quote: (seconds: number) => MicroUsd;
}
