import type { AnalysisServices } from "../analysis.js";
import type { BrandKit } from "../brand.js";
import type { TaskBrowser } from "../browser.js";
import type { ChatPlatform } from "../chat.js";
import type { MemberId, TaskId, ThreadRef } from "../ids.js";
import type { InboundMessage } from "../inbound.js";
import type { MediaServices, MediaStore } from "../media.js";
import type { ModelKeyProvider, ModelSpec } from "../model.js";
import type { PageStore } from "../pages.js";
import type { SkillSource } from "../skills/skill-source.js";
import type { Telemetry } from "../telemetry.js";
import type { ApprovalRequester, TaskResume } from "./approval.js";
import type { CarlCommands } from "./carl-tools.js";
import type { JobRun } from "./job-tools.js";
import type { QuestionAsker } from "./question-tool.js";
import type { StoppedBilling } from "./stopped-spend.js";

export interface TaskInput {
  readonly id: TaskId;
  readonly ref: ThreadRef;
  readonly memberId: MemberId;
  readonly model: ModelSpec;
  readonly maxOutputTokens: number;
  readonly trigger?: InboundMessage;
  readonly prompt?: string;
  /** Aborted when the member stops the run from Slack. */
  readonly signal?: AbortSignal;
  /** Carl's own commands, run as this task's member. Omitted where commands don't apply. */
  readonly commands?: CarlCommands;
  /** Continues a task that waited for an approval, instead of reading the conversation. */
  readonly resume?: TaskResume;
  /** The task may split its reading between helpers (ADR 0056). */
  readonly helpers?: boolean;
  /** Set for a run of a saved schedule (ADR 0034). */
  readonly schedule?: ScheduledRun;
  /** Returns the text of a successful public reply for schedule delivery. */
  readonly capturePublicReply?: boolean;
  /** Returns the text of a private reply too, because only its member receives it (ADR 0055). */
  readonly capturePrivateReply?: boolean;
  /** The request or its thread may hold text from outside, so every tool that may write asks. */
  readonly outside?: boolean;
}

/** One run of a saved schedule. The schedule comes from the task, never from the model. */
export interface ScheduledRun {
  /** What earlier runs saved for this one. Empty when there are none. */
  readonly notes: string;
  /** The JSON data from the webhook that started this run. */
  readonly payload?: string | undefined;
  readonly slackPayload?: boolean | undefined;
  readonly githubPayload?: boolean | undefined;
  /** The payload is what a watched page or feed holds. */
  readonly watchPayload?: boolean | undefined;
  /** A webhook-only schedule's run without a payload, such as its test run. */
  readonly noPayload?: boolean | undefined;
  /** The run after `confirm`: tools that change other systems are refused and notes aren't saved. */
  readonly testRun: boolean;
  /** Set for a job's check-in (ADR 0056), which saves its state instead of notes. */
  readonly job?: JobRun | undefined;
  /** Replaces the schedule's notes. */
  saveNotes(notes: string): Promise<void>;
}

/** `waiting`: the task stopped on an Ask call and resumes when a member decides it. */
export type TaskOutcome =
  | {
      outcome: "done";
      publicReply?: string;
      publicReplyFormat?: "slack";
      /** Text used for the channel summary when the reply streamed across steps. */
      finalStepText?: string;
    }
  | { outcome: "failed" }
  | { outcome: "limit"; message: string }
  | { outcome: "waiting" };

export interface TaskDependencies extends StoppedBilling {
  /** Buttons for one choice (ADR 0061). Only for a member's own message in Slack. */
  readonly questions?: QuestionAsker;
  /** Pauses a task on an Ask call. Without it, Ask calls are refused. */
  readonly approvals?: ApprovalRequester;
  /** Records a confirmed reply before any remaining task cleanup. */
  readonly onReplyPosted?: () => void;
  /** Records a notice attempt even if Slack cannot confirm it. Used to avoid a second notice. */
  readonly onReplyNoticeAttempted?: () => void;
  readonly chat: ChatPlatform;
  readonly models: ModelKeyProvider;
  readonly telemetry: Telemetry;
  readonly clock: () => number;
  /** Waits between retries when the provider is busy. Defaults to a timer; tests pass their own. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly topUpUrl?: string;
  readonly recall?: (ref: ThreadRef, request: string) => Promise<readonly string[]>;
  /** What the workspace's admins told Carl to always follow, added to every task's prompt. */
  readonly workspaceInstructions?: string;
  /** The workspace's skills and the member's own. Without it, no skill tool is offered. */
  readonly skills?: SkillSource;
  /** Runs Python for analysis. Without it, the run_python tool is not offered. */
  readonly analysis?: AnalysisServices;
  /** Images and speech (ADR 0053), with this thread's record of them. */
  readonly media?: MediaServices & { readonly store: MediaStore };
  /** Publishes web pages at a stable link. Without it, no page tool is offered. */
  readonly pages?: PageStore;
  /** The workspace's brand kit (ADR 0061). Read only by a task that makes a file. */
  readonly brand?: () => Promise<BrandKit | undefined>;
  /** Without `analysis`: one sentence on how an admin turns code runs on, for the model. */
  readonly analysisUnavailable?: string;
  /** A cloud browser for a member's own request. Without it, no browser tool is offered. */
  readonly browser?: TaskBrowser;
  /** Without `browser`: one sentence on how an admin turns it on, for the model. */
  readonly browserUnavailable?: string;
}
