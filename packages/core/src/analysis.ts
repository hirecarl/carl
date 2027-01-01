import type { BrandKit } from "./brand.js";
import type { CommandResult } from "./code-workspace.js";
import type { TaskId } from "./ids.js";
import type { MicroUsd } from "./money.js";

/** A UTF-8 text file written to the run's `in/` directory. */
export interface AnalysisInput {
  readonly name: string;
  readonly content: string;
}

export interface AnalysisFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface AnalysisRequest {
  /** The workspace's brand kit, for the files the code makes (ADR 0061). */
  readonly brand?: BrandKit | undefined;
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
