import {
  NotInstalledError,
  UpstreamError,
  ValidationError,
  approvalWait,
  auditPermalink,
  approvedCalls,
  auditToolName,
  chatCommand,
  describePendingCall,
  jobLimits,
  memberId,
  modelOptionValue,
  planMessage,
  replyPrivately,
  replySummary,
  runCodeTask,
  runMcpTask,
  runTask,
  taskId,
  workspaceId as workspaceSchema,
} from "@carl/core";
import type {
  ApprovalRequester,
  InboundMessage,
  JobRun,
  McpActor,
  MemberId,
  ModelSpec,
  OrgId,
  PendingCall,
  ScheduledRun,
  SuspendedTask,
  TaskDependencies,
  TaskId,
  TaskInput,
  TaskOutcome,
  ThreadRef,
  WorkspaceId,
} from "@carl/core";
import { parseGitHubReference } from "@carl/github";
import { escapeSlack, receiptText } from "@carl/slack";
import { Agent, getAgentByName } from "agents";
import { SerialJobExecutor } from "ai";
import { z } from "zod";
import { rejectedDecision, runApprovedCall } from "./approvals/run-call.js";
import type { Decision } from "./approvals/run-call.js";
import { staleClickText } from "./approvals/stale-click.js";
import { ApprovalStore } from "./approvals/store.js";
import { ThreadQuestions, showClosed } from "./thread-questions.js";
import type { ApprovalRow } from "./approvals/store.js";
import { ThreadBrowser, browserCheckSeconds } from "./browser/thread-browser.js";
import type { BrowserTaskContext } from "./browser/thread-browser.js";
import { carlCommands, scheduleCommands } from "./carl-commands.js";
import { unconfirmedApproval } from "./dropped-job-notices.js";
import {
  approvalId,
  approvalJob,
  answerJob,
  messageJob,
  parseThreadAgentName,
  scheduleJob,
  scheduleThreadName,
  startsCodingTask,
  threadAgentName,
  threadRef,
} from "./job.js";
import type { AnswerJob, ApprovalJob, MessageJob, ScheduleJob } from "./job.js";
import { knowledgeCommand } from "./knowledge-commands.js";
import { commandHelp, parseMcpCommand, slackToolName } from "./mcp/commands.js";
import { ThreadMedia, mediaRetentionMs } from "./media/store.js";
import { mcpSetupRequired } from "./mcp/workspace.js";
import type { McpSelection, Selection } from "./mcp/workspace.js";
import { memoryCommand } from "./memory-commands.js";
import { sameModel } from "./model-choices.js";
import { carlPaused, pausedMessage } from "./pause.js";
import { chooseReplyModel, parseReplyModel } from "./reply-model.js";
import { apiJob, isApiTask } from "./public-api/contracts.js";
import type { ApiJob } from "./public-api/contracts.js";
import { scheduleCommand } from "./schedule-commands.js";
import { scheduleOccurrence, scheduleRunKey } from "./schedule-records.js";
import type {
  ScheduleFinish,
  ScheduleFollowerDelivery,
  ScheduleLookup,
  ScheduleRecord,
  ScheduleTestReport,
} from "./schedule-records.js";
import { meterRun } from "./schedule-report.js";
import { shortSchedulePrompt, shortSlackPrompt } from "./slack-text.js";
import { instructionsCommand } from "./instructions-commands.js";
import { pageCommand } from "./pages/commands.js";
import { taskPageStore } from "./pages/task.js";
import { skillCommand } from "./skill-commands.js";
import { usageCommand } from "./usage-commands.js";
import { TaskResults } from "./task-results.js";
import { ThreadActivity, taskLink } from "./thread-activity.js";
import { eraseStorage } from "./storage-erase.js";
import { wipeCommand } from "./wipe-commands.js";
import { agentConfig, agentLogger, errorCode } from "./wiring/config.js";
import { slackPlatform } from "./wiring/slack.js";
import { wireThread } from "./wiring/thread.js";
import type { WorkspaceAgent } from "./workspace-agent.js";

const recentMessageLimit = 1_024;
const apiThreadKey = "api-thread";
const notYourQuestion = "Only the person I asked can answer this.";
const answerStopped = "I stopped before I could answer your choice. Please ask again.";
const notEligible =
  "Carl only works for full members of this Slack workspace, so it can't take requests from guests or from other workspaces.";
const notChosen =
  "A workspace admin chose who can use Carl, and you're not on the list. Ask an admin to add you.";
const privateRefusal = "I couldn't run this. I sent you a direct message with the reason.";
const sentPrivately = "I sent you the answer in a direct message.";
const noKeyMessage =
  "This workspace is set to use its own AI key, but none is saved. A workspace admin can save one in Carl's App Home, or switch back to Carl's AI there.";
const browserUnavailable =
  "Using websites in a browser is off here. If asked, say an admin can turn it on by adding Cloudflare Browser Run, as Carl's README describes.";
const approvedCallFailed =
  "Carl couldn't finish what was approved. Nothing more will run; ask again to retry.";
type ThreadWiring = Awaited<ReturnType<typeof wireThread>>;

/** Hosted Carl asks for a wipe on the dashboard, where it shows what is deleted first. */
function wipeDashboardUrl(env: Env) {
  const config = agentConfig(env);
  return config.CARL_MODE === "hosted" && config.CARL_WEB_URL
    ? new URL("/app/delete", config.CARL_WEB_URL).href
    : undefined;
}

/** A scheduled run carries its checked connection selection and schedule ID. */
interface TaskOptions {
  readonly route?: ScheduleMcpRoute | undefined;
  readonly scheduleId?: string | undefined;
  readonly modelOverride?: ModelSpec | undefined;
  readonly permalink?: () => Promise<string | null>;
  readonly onRunnerStart?: () => void;
}

interface ScheduleMcpRoute {
  readonly connectionIds: string[];
  readonly actor: McpActor;
  readonly selection: McpSelection;
}

/** What an approval request needs from the task that asked. */
interface ApprovalContext {
  readonly task: TaskInput;
  readonly orgId: OrgId | undefined;
  /** Set for a scheduled run, which has no member present: the creator decides by DM. */
  readonly scheduleId?: string | undefined;
  readonly modelOverride?: ModelSpec | undefined;
}

function unavailableModel(model: ModelSpec, wiring: ThreadWiring) {
  return !wiring.modelChoices.some((choice) => sameModel(choice, model));
}

/** A member's own skill is private to them, so nobody else sees or decides a change to it. */
function changesPersonalSkill(call: PendingCall) {
  return call.kind === "carl" && call.tool === "change_skill" && call.args.scope === "personal";
}

/** A personal skill is private, and browsers and pages are the requester's, so only they decide. */
function requesterDecides(call: PendingCall) {
  return call.kind === "browser" || call.kind === "page" || changesPersonalSkill(call);
}

/** Where the approval message went: its thread, or the DM it was sent to. */
function cardRef(row: ApprovalRow): ThreadRef {
  const { thread, card_channel: channel } = row;
  if (channel === null || channel === thread.channelId) return thread;
  return { workspaceId: thread.workspaceId, channelId: channel, threadTs: "" };
}

function interruptedApproval(row: ApprovalRow) {
  return row.status === "running" || (row.status === "rejected" && row.state !== null);
}

const rowTask = (row: ApprovalRow) => ({
  id: row.task_id,
  ref: row.thread,
  memberId: row.requester,
  ...(row.trigger && { trigger: row.trigger }),
});

/** Set in a thread where a job checks in, so its owner's reply can answer a question. */
const jobThreadKey = "job-thread";

type JobStatus = NonNullable<Awaited<ReturnType<WorkspaceAgent["jobStatus"]>>>;

/** A job's check-in for the task. Like notes, changes go to its own job only. */
function jobRun(
  wiring: ThreadWiring,
  { workspaceId, scheduleId }: ScheduleLookup,
  { doneWhen, plan, question, answer }: JobStatus["job"],
  { budget, last }: Pick<JobRun, "budget" | "last">,
): JobRun {
  return {
    doneWhen,
    plan,
    budget,
    last,
    ...(question !== null && answer !== null && { answer: { question, text: answer } }),
    update: async (change) =>
      (await wiring.workspace()).saveJob({ workspaceId, scheduleId, change }),
  };
}

const browserLinkRequest = z.object({ member: memberId, control: z.boolean() });

/** A scheduled run for the task. The run saves notes for its own schedule only. */
function scheduledRun(
  wiring: ThreadWiring,
  { workspaceId, scheduleId }: ScheduleLookup,
  run: Omit<ScheduledRun, "saveNotes">,
): ScheduledRun {
  return {
    ...run,
    saveNotes: async (notes) => {
      await (await wiring.workspace()).saveScheduleNotes({ workspaceId, scheduleId, notes });
    },
  };
}

async function selectMcpTools({ mcp, deps }: ThreadWiring, request: Selection) {
  try {
    return await mcp?.tools(request);
  } catch (error) {
    deps.logger.warn("mcp.selection.failed", { taskId: request.taskId, code: errorCode(error) });
  }
}

async function checkScheduleConnections(
  { mcp }: ThreadWiring,
  { ref }: Pick<TaskInput, "ref">,
  actor: McpActor,
  ids: readonly string[],
) {
  const [first] = ids;
  if (!first) return {};
  const connectionIds = [...ids];
  const selection = await mcp?.tools({ actor, connectionIds });
  const unavailable = selection?.unavailable;
  const missing =
    unavailable?.id ?? ids.find((id) => !selection?.tools.some((tool) => tool.connectionId === id));
  const personal = selection?.catalog.find(
    ({ connectionId, private: personal }) => personal && ids.includes(connectionId),
  );
  if (missing || !selection || (selection.private && !ref.channelId.startsWith("D"))) {
    return {
      failure: {
        unavailableConnectionId: missing ?? personal?.connectionId ?? first,
        reason:
          unavailable?.message ??
          selection?.notices[0] ??
          "This connection is unavailable for this run.",
      },
    };
  }
  return { route: { connectionIds, actor, selection } satisfies ScheduleMcpRoute };
}

export class ThreadAgent extends Agent<Env> {
  private readonly executor = new SerialJobExecutor();
  private recentMessageTs: string[] | undefined;
  protected readonly wireTask = wireThread;
  private readonly activity = new ThreadActivity(this.ctx);
  /** Aborts the run in progress when the member presses Stop in Slack. */
  private running: AbortController | undefined;
  /** Approval requests and the working state of the tasks waiting on them. */
  private readonly approvals = new ApprovalStore(this.sql.bind(this));
  /**
   * Large MCP results of the running or waiting task. A crashed task's are deleted here after an
   * hour; a task waiting on an approval keeps them until it ends or the approval expires.
   */
  private readonly results = new TaskResults(this.sql.bind(this), this.approvals.waitingTasks());

  private readonly questions = new ThreadQuestions(this.sql.bind(this));

  /** Generated files of this thread, and the record that stops a retry paying twice. */
  private readonly media = new ThreadMedia(this.ctx.storage.sql, async () => {
    await this.schedule(new Date(Date.now() + mediaRetentionMs + 60_000), "expireMedia");
  });

  /** Retention has passed for a file saved a week ago. */
  expireMedia() {
    this.media.expire();
  }

  /** Set while a workspace wipe clears this thread, so queued work gives up. */
  private wiping = false;

  /** The thread's cloud browser (ADR 0054). Tests give it a fake one. */
  protected browserBinding = () => this.env.BROWSER;
  private readonly browser = new ThreadBrowser({
    storage: this.ctx.storage,
    binding: () => this.browserBinding(),
    workspace: (id) => getAgentByName(this.env.WORKSPACE_AGENT, id),
    watch: (on) => this.watchBrowser(on),
  });

  /** Stops what this thread is doing and deletes what it holds (ADR 0060). */
  async wipe(): Promise<void> {
    this.wiping = true;
    try {
      this.running?.abort();
      await this.executor.run(async () => {
        await this.browser.closeAll();
        try {
          await this.env.CODE_SANDBOX?.getByName(this.name).destroy();
        } catch (error) {
          // An idle container stops by itself, and holds no data afterwards.
          agentLogger().warn("wipe.sandbox_failed", { code: errorCode(error) });
        }
        await this.activity.settled();
        await this.erase();
      });
    } finally {
      this.wiping = false;
    }
  }

  private async erase() {
    eraseStorage(this.ctx.storage);
    this.recentMessageTs = undefined;
    await this.ctx.storage.deleteAlarm();
  }

  /**
   * Puts the thread on its workspace's list before it stores anything. False while a wipe runs, or
   * for work from before one.
   */
  private async enter(workspaceId: WorkspaceId, at?: number) {
    if (this.wiping) return false;
    const workspace = await getAgentByName(this.env.WORKSPACE_AGENT, workspaceId);
    const { admitted, stale } = await workspace.enterThread(this.name, at);
    if (stale) await this.erase();
    return admitted;
  }

  async run(rawJob: MessageJob): Promise<"failed-before-reply" | undefined> {
    const { message: inbound, eventId } = messageJob.parse(rawJob);
    if (threadAgentName(inbound) !== this.name) {
      throw new ValidationError("Job thread does not match this agent");
    }

    let outcome: "failed-before-reply" | undefined;
    await this.executor.run(async () => {
      const { workspaceId, channelId, threadTs, userId, messageTs } = inbound;
      const ref = { workspaceId, channelId, threadTs };
      if (!(await this.enter(workspaceId, Number(messageTs) * 1_000))) return;
      let recorded: (() => Promise<void>) | undefined;
      let needsNotice = true;
      try {
        if (inbound.trigger === "follow-up" && !(await this.ctx.storage.get("engaged"))) return;
        // Slack can deliver one post with different event IDs. The post is recorded when the run
        // ends, so a run the platform cut short (a restart) can be retried by the queue.
        const key = "recent-message-ts";
        const seen = (this.recentMessageTs ??= (await this.ctx.storage.get<string[]>(key)) ?? []);
        if (seen.includes(messageTs)) return;
        recorded = () => {
          const recent = [...seen.slice(1 - recentMessageLimit), messageTs];
          // A live agent can still deduplicate if writing the completion record fails.
          this.recentMessageTs = recent;
          return this.ctx.storage.put(key, recent);
        };

        const wiring = await this.wireTask(this.env, workspaceId, undefined, inbound);
        const {
          deps,
          chat,
          workspace,
          mcp,
          orgId,
          knowledge,
          memory,
          model,
          maxOutputTokens,
          admins,
        } = wiring;
        // Guests, restricted accounts and other workspaces' members can't spend this workspace's credits.
        const refusal = (await chat.isOutsider(workspaceId, userId))
          ? notEligible
          : (await (await workspace()).mayUseCarl(workspaceId, userId))
            ? undefined
            : notChosen;
        if (refusal) {
          needsNotice = false;
          // A follow-up may not be meant for Carl, so it gets no note.
          if (
            inbound.trigger !== "follow-up" &&
            (await (await workspace()).claimRefusalNote(userId, workspaceId))
          )
            await chat.postPrivateMessage(ref, userId, refusal, "");
          return;
        }
        // A typed message replaces the buttons Carl offered this member.
        await this.questions.closeFor(chat, ref, userId);
        const request = parseReplyModel(inbound.text);
        const message = request ? { ...inbound, text: request.text } : inbound;
        const input = {
          id: taskId.parse(eventId),
          ref,
          memberId: userId,
          model,
          maxOutputTokens,
          trigger: message,
          text: message.text,
          commands: carlCommands(message, wiring),
          // Carl quoted an API request here, and its text may come from outside.
          outside: (await this.ctx.storage.get(apiThreadKey)) === true,
        };
        const command = request ? undefined : parseMcpCommand(message);
        const usage =
          request || command
            ? undefined
            : await usageCommand(message, {
                store: workspace,
                isAdmin: (member) => admins.isAdmin(member),
              });
        const instructions =
          request || command || usage
            ? undefined
            : await instructionsCommand(message, {
                store: workspace,
                isAdmin: (member) => admins.isAdmin(member),
              });
        const skills =
          request || command || usage || instructions
            ? undefined
            : ((await skillCommand(message, { store: workspace, orgId })) ??
              (wiring.pagesUrl && (await pageCommand(message, orgId, workspace))));
        if (skills) {
          for (const [index, text] of skills.texts.entries()) {
            if (skills.private)
              await replyPrivately(chat, ref, userId, text, index ? undefined : sentPrivately);
            else await chat.postMessage(ref, text);
            needsNotice = false;
          }
        } else if (usage) {
          await replyPrivately(deps.chat, ref, userId, usage);
        } else if (instructions) {
          await chat.postMessage(ref, instructions);
        } else if (command) {
          if (!mcp) await deps.chat.postMessage(ref, mcpSetupRequired);
          else if (command === "help") await deps.chat.postMessage(ref, commandHelp);
          else {
            const result = await mcp.command({
              action: command,
              actor: { memberId: userId, orgId },
              channelId,
              threadTs,
            });
            if (result.acknowledgment)
              await replyPrivately(deps.chat, ref, userId, result.text, result.acknowledgment);
            else await deps.chat.postMessage(ref, result.text);
          }
        } else {
          const saved: ScheduleRecord[] = [];
          const schedules = {
            ...scheduleCommands(wiring, message),
            testRun: (schedule: ScheduleRecord) => saved.push(schedule),
          };
          const reply = request
            ? undefined
            : ((await wipeCommand(message, {
                store: workspace,
                dashboardUrl: wipeDashboardUrl(this.env),
              })) ??
              (await scheduleCommand(message, schedules)) ??
              (await memoryCommand(message, memory(message))) ??
              (await knowledgeCommand(message, knowledge(message))) ??
              (await this.answerJob(message, wiring)));
          if (reply) {
            await chat.postMessage(ref, reply);
            needsNotice = false;
            // A test run is a task, so it is admitted like one: not while Carl is paused or
            // the workspace has no active plan.
            if (saved.length > 0 && (await this.admitted(wiring, ref, userId))) {
              for (const schedule of saved) await this.testSchedule(schedule, ref, wiring);
            }
          } else if (await this.admitted(wiring, ref, userId)) {
            const selection =
              request &&
              (await chooseReplyModel(request, wiring.modelChoices, model, () =>
                chat.memberRole(workspaceId, userId),
              ));
            if (selection && "error" in selection) {
              await chat.postMessage(ref, selection.error);
              return;
            }
            if (selection?.note) await chat.postMessage(ref, selection.note);
            const modelOverride = selection?.model;
            await this.whileRunning((signal) =>
              this.executeTask({ ...input, model: modelOverride ?? model, signal }, wiring, {
                modelOverride,
                onRunnerStart: () => {
                  // Runners report their own failures, including errors they rethrow.
                  needsNotice = false;
                },
              }),
            );
          }
        }
        needsNotice = false;
        if (message.trigger !== "follow-up") await this.ctx.storage.put("engaged", true);
      } catch (error) {
        if (error instanceof NotInstalledError) {
          agentLogger().info("workspace.not_installed", { workspaceId });
          return;
        }
        agentLogger().error("task.failed", { eventId, workspaceId, code: errorCode(error) });
        if (needsNotice) outcome = "failed-before-reply";
      } finally {
        // A bookkeeping failure after a reply must not cause another run or failure notice.
        try {
          await recorded?.();
        } catch (error) {
          agentLogger().error("task.record.failed", {
            eventId,
            workspaceId,
            code: errorCode(error),
          });
        }
      }
    });
    return outcome;
  }

  /** Takes the message as the answer a job in this thread waits for from this member. */
  private async answerJob(message: InboundMessage, { workspace, orgId }: ThreadWiring) {
    const text = chatCommand(message.text).slice(0, 4_000);
    if (!text || !(await this.ctx.storage.get(jobThreadKey))) return;
    const { workspaceId, channelId, threadTs, userId: memberId } = message;
    const scope = { workspaceId, orgId, memberId, channelId, threadTs };
    const id = await (await workspace()).answerJob({ ...scope, text });
    return id && `Thanks. Carl goes on with job \`${id}\` now.`;
  }

  /**
   * A press on one of Carl's question buttons: the member's reply in this thread (ADR 0061).
   * Nothing is parsed as a command, and the run counts as outside text, so it can't approve a write.
   */
  async answerQuestion(rawJob: AnswerJob): Promise<void> {
    const job = answerJob.parse(rawJob);
    if (job.thread !== this.name) throw new ValidationError("Answer does not match this agent");
    const ref = parseThreadAgentName(this.name);
    if (!ref) return;
    await this.executor.run(async () => {
      const { workspaceId, memberId, questionId } = job;
      if (!(await this.enter(workspaceId))) return;
      const found = this.questions.get(questionId);
      const chosen = found?.asked.options[job.option];
      if (!found || chosen === undefined) return;
      const wiring = await this.wireTask(this.env, workspaceId);
      const { chat, workspace, model, maxOutputTokens } = wiring;
      // Only the member who was asked, and only while they may still use Carl.
      if (memberId !== found.requester) {
        await chat.postEphemeral(ref, memberId, notYourQuestion);
        return;
      }
      if (
        (await chat.isOutsider(workspaceId, memberId)) ||
        !(await (await workspace()).mayUseCarl(workspaceId, memberId))
      )
        return;
      // A press still marked as running was cut off, as the platform can stop a run. It is not
      // run again, because it may already have asked for a write.
      if (found.running) {
        await showClosed(chat, ref, found, chosen);
        await chat.postMessage(ref, answerStopped);
        this.questions.finish(questionId);
        return;
      }
      if (!this.questions.claim(questionId, memberId)) {
        if (found.open) await this.questions.close(chat, ref, found);
        return;
      }
      await showClosed(chat, ref, found, chosen);
      const id = taskId.parse(`answer-${questionId}`);
      const text = `Chosen: ${chosen}`;
      // The time of the press, so the thread read includes the question.
      const messageTs = (Date.now() / 1_000).toFixed(6);
      const trigger = { ...ref, messageTs, userId: memberId, eventId: id, text };
      // The runner sets this from a callback, so it is a property and not a variable.
      const notice = { needed: true };
      try {
        if (await this.admitted(wiring, ref, memberId)) {
          const inbound = { ...trigger, trigger: "follow-up" as const };
          const commands = carlCommands(inbound, wiring);
          const task = {
            id,
            ref,
            memberId,
            model,
            maxOutputTokens,
            trigger: inbound,
            text,
            commands,
          };
          await this.whileRunning((signal) =>
            this.executeTask({ ...task, outside: true, signal }, wiring, {
              onRunnerStart: () => {
                // Runners report their own failures, including errors they rethrow.
                notice.needed = false;
              },
            }),
          );
        }
      } catch (error) {
        agentLogger().error("answer.task.failed", { workspaceId, code: errorCode(error) });
        if (notice.needed) await chat.postMessage(ref, answerStopped);
      }
      this.questions.finish(questionId);
    });
  }

  /** Runs a request from the public API in the thread it opened in the member's DM (ADR 0055). */
  runApiTask(rawJob: ApiJob): Promise<void> {
    const job = apiJob.parse(rawJob);
    if (job.thread !== this.name) throw new ValidationError("API task does not match this agent");
    // Setup counts as running, so a stop sent during it isn't lost.
    const run = async (signal: AbortSignal) => {
      const { workspaceId, taskId: id } = job;
      // The thread's own timestamp dates the job, so one from before a wipe is dropped.
      const openedAt = Number(job.thread.split(":").at(-1)) * 1_000;
      if (!(await this.enter(workspaceId, openedAt))) return;
      const workspace = await getAgentByName(this.env.WORKSPACE_AGENT, workspaceId);
      await this.ctx.storage.put(apiThreadKey, true);
      const request = await workspace.claimApiTask(job);
      if (!request) return;
      const { ref, memberId, prompt: text } = request;
      // No trigger kind: a coding task needs a member's own message in Slack.
      const trigger = { ...ref, messageTs: ref.threadTs, userId: memberId, eventId: id, text };
      try {
        // An admin may have removed the member while the request waited.
        if (!(await workspace.mayUseCarl(workspaceId, memberId)))
          throw new ValidationError("This member can no longer use Carl");
        const wiring = await this.wireTask(this.env, workspaceId, undefined, trigger);
        const { model, maxOutputTokens } = wiring;
        const commands = carlCommands(trigger, wiring);
        const task = { id, ref, memberId, model, maxOutputTokens, trigger, text, commands };
        const capture = { capturePublicReply: true, capturePrivateReply: true };
        await this.executeTask({ ...task, ...capture, outside: true, signal }, wiring);
      } catch (error) {
        agentLogger().error("api.task.failed", { workspaceId, taskId: id, code: errorCode(error) });
        // Does nothing when the run already reported its own end.
        this.activity.record(
          { id, ref, memberId },
          { workspace: () => Promise.resolve(workspace) },
          undefined,
          { event: "finish", status: "failed", link: null },
        );
      }
    };
    return this.executor.run(() => this.whileRunning(run));
  }

  /** Stops one API task. True when it was waiting for an approval. */
  async stopApiTask(ref: ThreadRef, rawId: TaskId) {
    const id = taskId.parse(rawId);
    const waiting = this.approvals.pendingFor(id);
    for (const approval of waiting) await this.expire(approval, "Stopped. Carl ran nothing more.");
    if (!waiting.length) this.stop(ref);
    return waiting.length > 0;
  }

  runSchedule(rawJob: ScheduleJob, finalDelivery = false): Promise<void> {
    const job = scheduleJob.parse(rawJob);
    const lastDelivery = z.boolean().parse(finalDelivery);
    return this.executor.run(async () => {
      const { workspaceId, scheduleId, occurrence } = job;
      if (!(await this.enter(workspaceId))) return;
      const workspace = await getAgentByName(this.env.WORKSPACE_AGENT, workspaceId);
      const destination = await workspace.scheduleDestination(job);
      if (!destination) return;
      if (scheduleThreadName(job, destination) !== this.name) {
        throw new ValidationError("Scheduled task destination does not match this agent");
      }
      if (carlPaused(this.env)) {
        // The run stays queued, so the workspace's cleanup sends it again once Carl resumes.
        agentLogger().info("schedule.paused", { workspaceId, scheduleId, occurrence });
        return;
      }
      const run = await workspace.startScheduleRun(job);
      if (run.kind === "skip") return;

      const attempt = { workspaceId, scheduleId, occurrence, attempt: run.attempt };
      const {
        creator,
        channelId,
        prompt,
        orgId,
        connectionIds,
        notes,
        rule,
        job: jobState,
      } = run.schedule;
      if (jobState) await this.ctx.storage.put(jobThreadKey, true);
      const modelOverride = run.schedule.model ?? undefined;
      const id = taskId.parse(`schedule:${scheduleId}:${String(occurrence)}`);
      let started = run.anchorTs !== null;
      let cost: (() => number) | undefined;
      let permalink: (() => Promise<string | null>) | undefined;
      try {
        const wired = await this.wireTask(this.env, workspaceId);
        if ((wired.orgId ?? null) !== orgId) throw new NotInstalledError();
        const meter = meterRun(wired.deps.billing, id);
        cost = meter.cost;
        const thread = { ...wired, deps: { ...wired.deps, billing: meter.billing } };
        const { chat, maxOutputTokens } = thread;
        const model = modelOverride ?? thread.model;
        const actor = { memberId: creator, orgId: orgId ?? undefined };
        const pendingTask = {
          id,
          ref: { workspaceId, channelId, threadTs: "" },
          memberId: creator,
        };
        // A run that ends before its task starts still shows in the creator's activity.
        const failedEarly = () => {
          this.activity.recordFailure(pendingTask, thread, {
            event: "start",
            kind: "schedule",
            scheduleId,
            channelId,
          });
        };
        const pauseUnavailable = async (
          pause: NonNullable<ScheduleFinish["pause"]>,
          failure?: Pick<ScheduleFinish, "unavailableConnectionId" | "unavailableModel" | "reason">,
        ) => {
          started = true;
          failedEarly();
          await workspace.finishScheduleRun({ ...attempt, outcome: "failed", pause, ...failure });
        };
        if (modelOverride && unavailableModel(modelOverride, thread)) {
          agentLogger().warn("schedule.model.unavailable", {
            workspaceId,
            scheduleId,
            provider: modelOverride.provider,
            modelId: modelOverride.id,
          });
          await pauseUnavailable("model_unavailable", { unavailableModel: modelOverride });
          return;
        }
        // Recheck access as the creator before posting or charging. RPC errors retry the run.
        const { route, failure } = await checkScheduleConnections(
          thread,
          pendingTask,
          actor,
          connectionIds,
        );
        if (failure) {
          agentLogger().warn("schedule.connection.unavailable", {
            workspaceId,
            taskId: id,
            connectionId: failure.unavailableConnectionId,
          });
          await pauseUnavailable("connection_unavailable", failure);
          return;
        }
        let threadTs = destination.threadTs ?? run.anchorTs;
        if (threadTs === null) {
          // Slack can post the anchor even if we never receive its timestamp.
          started = true;
          try {
            threadTs = await chat.postMessage(
              { workspaceId, channelId, threadTs: "" },
              `Scheduled task ${scheduleId}: ${rule.kind === "watch" ? `${escapeSlack(rule.url)} changed. ` : ""}${shortSlackPrompt(prompt)}`,
            );
          } catch (error) {
            failedEarly();
            throw error;
          }
          await workspace.recordScheduleAnchor({ ...attempt, anchorTs: threadTs });
        }
        const ref = { workspaceId, channelId, threadTs };
        let messageTs: string | undefined;
        if (
          destination.threadTs !== null &&
          run.trigger === "timer" &&
          rule.kind === "weekly" &&
          !jobState
        )
          chat.observePosts(ref, (ts) => {
            messageTs ??= ts;
          });
        const schedule = scheduledRun(
          thread,
          { workspaceId, scheduleId },
          {
            notes,
            testRun: false,
            ...(jobState &&
              run.job && { job: jobRun(thread, { workspaceId, scheduleId }, jobState, run.job) }),
            ...(run.payload === null
              ? { noPayload: rule.kind === "webhook" }
              : {
                  payload: run.payload,
                  ...(run.trigger === "slack" && { slackPayload: true }),
                  ...(run.trigger === "github" && { githubPayload: true }),
                  // A watch's runs carry what it read; it has no webhook.
                  ...(rule.kind === "watch" && { watchPayload: true }),
                }),
          },
        );
        const input = {
          id,
          ref,
          memberId: creator,
          model,
          maxOutputTokens,
          prompt,
          schedule,
          capturePublicReply: true,
        };
        const runLink = taskLink(chat, ref, id);
        permalink = runLink;
        started = true;
        const result = await this.whileRunning((signal) =>
          this.executeTask({ ...input, text: prompt, signal }, thread, {
            route,
            scheduleId,
            modelOverride,
            permalink: runLink,
          }),
        );
        const report = {
          ...attempt,
          cost: meter.cost(),
          permalink: await permalink(),
        };
        if (result.outcome === "limit") {
          const { paused, notice } = await workspace.finishScheduleRun({
            ...report,
            outcome: "limited",
            limitMessage: result.message,
          });
          await chat.postMessage(
            ref,
            jobState && !paused
              ? (notice ?? `Carl stopped a check-in of job \`${scheduleId}\`. ${result.message}`)
              : jobState
                ? `Paused job \`${scheduleId}\`. ${result.message}\nRaise its cap with \`@carl job ${scheduleId} cap $<amount>\` or wait for the limit to end, then use \`@carl job resume ${scheduleId}\`.`
                : paused
                  ? `Paused schedule ${scheduleId}: ${result.message}\nResume it with \`@carl schedule resume ${scheduleId}\` after adding credits.`
                  : `Carl stopped a run of schedule ${scheduleId}. ${result.message}`,
          );
        } else {
          // Release the run claim while the approval waits to resume in Slack.
          const waiting = result.outcome === "waiting" ? { waiting: true as const } : {};
          const outcome = result.outcome === "failed" ? "failed" : "done";
          const { state, notice } = await workspace.finishScheduleRun({
            ...report,
            outcome,
            ...waiting,
            ...(messageTs && { messageTs }),
          });
          if (notice) await chat.postMessage(ref, notice);
          if (state === "done" && result.outcome === "done") {
            const summary =
              destination.threadTs === null && rule.kind !== "once" && !result.publicReplyFormat
                ? replySummary(result.finalStepText ?? result.publicReply)
                : undefined;
            if (summary) {
              try {
                await chat.updateMessage(
                  ref,
                  threadTs,
                  // The prompt stays, so a follow-up in the thread still has the request.
                  `${summary}\n\nDetails in the thread. Scheduled task ${scheduleId}: ${rule.kind === "watch" ? `${escapeSlack(rule.url)} changed. ` : ""}${shortSchedulePrompt(prompt)}`,
                  "plain",
                );
              } catch {
                agentLogger().warn("schedule.anchor.update_failed", {
                  workspaceId,
                  scheduleId,
                  taskId: id,
                });
              }
            }
            await this.deliverScheduleFollowers(
              thread,
              { ...attempt, orgId: orgId ?? undefined, channelId },
              result,
            );
          }
        }
      } catch (error) {
        const logger = agentLogger();
        const notInstalled = error instanceof NotInstalledError;
        if (notInstalled) {
          logger.info("workspace.not_installed", { workspaceId, taskId: id });
        } else {
          logger.error("schedule.run.failed", { workspaceId, taskId: id, code: errorCode(error) });
        }
        let retry = !started && !notInstalled;
        try {
          const { state } = await workspace.finishScheduleRun({
            ...attempt,
            outcome: retry && !lastDelivery ? "queued" : "failed",
            ...(cost && { cost: cost() }),
            permalink: await permalink?.(),
            ...(notInstalled && { pause: "not_installed" as const }),
          });
          retry &&= state !== "failed";
        } catch (finishError) {
          logger.error("schedule.finish.failed", {
            workspaceId,
            taskId: id,
            code: errorCode(finishError),
          });
        }
        // RPC errors can reach platform logs, so keep provider details out of the rejection.
        if (retry) throw new UpstreamError("Scheduled task setup failed");
      }
    });
  }

  private async deliverScheduleFollowers(
    wiring: ThreadWiring,
    run: Omit<ScheduleFollowerDelivery, "text" | "format">,
    outcome: TaskOutcome,
  ) {
    if (run.channelId.startsWith("D") || outcome.outcome !== "done" || !outcome.publicReply?.trim())
      return;
    try {
      await (
        await wiring.workspace()
      ).deliverScheduleFollowers({
        ...run,
        text: outcome.publicReply,
        format: outcome.publicReplyFormat,
      });
    } catch (error) {
      agentLogger().warn("schedule.follow.delivery_failed", {
        scheduleId: run.scheduleId,
        occurrence: run.occurrence,
        code: errorCode(error),
      });
    }
  }

  /**
   * Runs a schedule `confirm` just saved, once, in the confirm thread and charged to its creator.
   * Tools that change other systems are refused, and the run changes no schedule state.
   */
  private async testSchedule(schedule: ScheduleRecord, ref: ThreadRef, wiring: ThreadWiring) {
    const { id: scheduleId, creator, prompt, connectionIds, orgId, rule } = schedule;
    const { chat, maxOutputTokens } = wiring;
    const model = schedule.model ?? wiring.model;
    if (schedule.model && unavailableModel(schedule.model, wiring)) {
      await chat.postMessage(
        ref,
        `Test run skipped because model \`${modelOptionValue(model)}\` is unavailable.`,
      );
      return;
    }
    if (wiring.coding && parseGitHubReference(prompt)) {
      await chat.postMessage(
        ref,
        "Skipped the test run: coding runs push a branch and open a pull request.",
      );
      return;
    }
    const { workspaceId } = ref;
    const occurrence = Date.now();
    const id = taskId.parse(`schedule:${scheduleId}:test:${String(occurrence)}`);
    const meter = meterRun(wiring.deps.billing, id);
    const thread = { ...wiring, deps: { ...wiring.deps, billing: meter.billing } };
    const run = { notes: "", testRun: true, noPayload: rule.kind === "webhook" };
    const input = {
      id,
      ref,
      memberId: creator,
      model,
      maxOutputTokens,
      prompt,
      text: prompt,
      schedule: scheduledRun(wiring, { workspaceId, scheduleId }, run),
    };
    const actor = { memberId: creator, orgId: orgId ?? undefined };
    const link = taskLink(chat, ref, id);
    let outcome: ScheduleTestReport["outcome"] = "failed";
    try {
      const { route, failure } = await checkScheduleConnections(
        thread,
        input,
        actor,
        connectionIds,
      );
      if (failure) {
        await chat.postDirectMessage(
          workspaceId,
          creator,
          `Test run of schedule ${scheduleId} skipped. Connection \`${failure.unavailableConnectionId}\` is unavailable.`,
        );
      } else {
        await chat.postMessage(
          ref,
          `Test run of schedule ${scheduleId}. Carl blocks changes to other systems, so this shows what a run will post.`,
        );
        const result = await this.whileRunning((signal) =>
          this.executeTask({ ...input, signal }, thread, { route, scheduleId, permalink: link }),
        );
        if (result.outcome === "limit") {
          outcome = "limited";
          await chat.postMessage(ref, `Test run stopped: ${result.message}`);
        } else outcome = result.outcome;
      }
    } catch (error) {
      agentLogger().error("schedule.test.failed", {
        workspaceId,
        taskId: id,
        code: errorCode(error),
      });
    }
    const permalink = await link();
    try {
      const report = {
        workspaceId,
        scheduleId,
        occurrence,
        outcome,
        cost: meter.cost(),
        permalink,
      };
      await (await wiring.workspace()).recordScheduleTest(report);
    } catch (error) {
      agentLogger().warn("schedule.history.failed", {
        workspaceId,
        taskId: id,
        code: errorCode(error),
      });
    }
  }

  /** Stops the run in progress. Returns false when nothing was running, such as a late stop. */
  stop(rawRef: ThreadRef): boolean {
    const ref = threadRef.parse(rawRef);
    if (threadAgentName(ref) !== this.name) {
      throw new ValidationError("Stop request does not match this agent");
    }
    if (!this.running) {
      const waiting = this.approvals.browserWait();
      if (waiting.length)
        this.ctx.waitUntil(
          this.executor.run(async () => {
            for (const { id } of waiting)
              await this.expire(id, "Stopped. Carl closed the browser.");
          }),
        );
      return waiting.length > 0;
    }
    if (this.running.signal.aborted) return false;
    this.running.abort();
    return true;
  }

  /** A member clicked Approve or Reject. Slack retries and duplicate deliveries do nothing. */
  decideApproval(rawJob: ApprovalJob): Promise<void> {
    const job = approvalJob.parse(rawJob);
    if (job.thread !== this.name) {
      throw new ValidationError("Approval does not match this agent");
    }
    return this.executor.run(() => this.decide(job));
  }

  /** Checks the stored decision without running it or exposing the approval's contents. */
  approvalPending(rawJob: ApprovalJob): boolean {
    const job = approvalJob.parse(rawJob);
    if (job.thread !== this.name) throw new ValidationError("Approval does not match this agent");
    const row = this.approvals.get(job.approvalId);
    return (
      row?.thread.workspaceId === job.workspaceId &&
      row.card_channel === job.cardChannel &&
      row.card_ts === job.cardTs &&
      row.status === "pending" &&
      row.expires_at > Date.now()
    );
  }

  /** A live link to the browser, for the member who opened it and nobody else. */
  async browserLink(rawRequest: { readonly member: MemberId; readonly control: boolean }) {
    const { member, control } = browserLinkRequest.parse(rawRequest);
    const [segment = ""] = this.name.split(":");
    const account = workspaceSchema.parse(decodeURIComponent(segment));
    const workspace = await getAgentByName(this.env.WORKSPACE_AGENT, account);
    if (!(await workspace.mayUseCarl(account, member))) return { kind: "refused" as const };
    return this.browser.link(member, control);
  }

  /** Called on a timer while a browser is open, also after a restart. */
  async checkBrowser() {
    await this.browser.check();
  }

  private async watchBrowser(on: boolean) {
    for (const { id, callback } of await this.listSchedules())
      if (callback === "checkBrowser") await this.cancelSchedule(id);
    if (on) await this.scheduleEvery(browserCheckSeconds, "checkBrowser");
  }

  /** Closes the task's browser unless the task is waiting for the member to decide about it. */
  private async endBrowser(task: ApprovalRow["task_id"]) {
    if (!this.approvals.browserWait().some(({ task_id: waiting }) => waiting === task))
      await this.browser.close(task);
  }

  /** The approval's time passed without a decision. */
  expireApproval(payload: unknown): Promise<void> {
    const { id } = z.object({ id: approvalId }).parse(payload);
    return this.executor.run(() => this.expire(id));
  }

  private async whileRunning<Result>(work: (signal: AbortSignal) => Promise<Result>) {
    const running = new AbortController();
    this.running = running;
    try {
      return await work(running.signal);
    } finally {
      this.running = undefined;
    }
  }

  private async decide(job: ApprovalJob) {
    if (!(await this.enter(job.workspaceId))) return;
    const logger = agentLogger();
    const fields = { approvalId: job.approvalId, workspaceId: job.workspaceId };
    const row = this.approvals.get(job.approvalId);
    if (
      row?.thread.workspaceId !== job.workspaceId ||
      row.card_channel !== job.cardChannel ||
      row.card_ts !== job.cardTs
    ) {
      logger.warn("approval.unknown", fields);
      return;
    }
    // The executor awaits the previous decision, including its cleanup. An unfinished row
    // here belongs to a run that already stopped, even when this delivery is a new click.
    if (interruptedApproval(row)) return this.settleInterruptedApproval(row);
    const wiring = await this.wireTask(
      this.env,
      job.workspaceId,
      undefined,
      row.trigger ?? undefined,
    );
    if ((wiring.orgId ?? null) !== row.org_id) {
      logger.info("workspace.not_installed", fields);
      return;
    }
    if (row.status !== "pending") return this.answerStaleClick(row.id, job, wiring);
    // A click after the deadline is treated as expiry.
    if (row.expires_at <= Date.now()) {
      await this.expire(row.id);
      return this.answerStaleClick(row.id, job, wiring);
    }
    if (
      job.decision !== "always" &&
      job.memberId !== row.requester &&
      (requesterDecides(row.call) || !(await wiring.admins.isAdmin(job.memberId)))
    ) {
      await wiring.chat.postEphemeral(
        cardRef(row),
        job.memberId,
        requesterDecides(row.call)
          ? `Only <@${row.requester}> can decide this.`
          : `Only <@${row.requester}> or a workspace admin can approve or reject this.`,
      );
      logger.info("approval.refused", { ...fields, code: "not_requester_or_admin" });
      return;
    }
    // A member an admin has since removed gets nothing run for them, whoever clicks (ADR 0058).
    const workspace = await wiring.workspace();
    if (!(await workspace.mayUseCarl(job.workspaceId, row.requester)))
      return this.closeForRemovedMember(row, job, wiring);
    if (row.schedule_id !== null) {
      const lookup = { workspaceId: job.workspaceId, scheduleId: row.schedule_id };
      if ((await workspace.jobStatus(lookup))?.status === "deleted")
        return this.expire(row.id, "This job has ended, so Carl didn't run the request.");
    }
    const now = Date.now();
    const always = job.decision === "always";
    const grant = always ? await this.grantAlwaysAllow(row, job, wiring) : undefined;
    if (always && !grant) return;
    const approve = job.decision !== "reject";
    const decided = this.approvals.decide(
      row.id,
      approve ? "running" : "rejected",
      job.memberId,
      now,
    );
    if (!decided) {
      if (this.approvals.get(row.id)?.status === "pending") await this.expire(row.id);
      return this.answerStaleClick(row.id, job, wiring);
    }
    logger.info("approval.decided", { ...fields, taskId: row.task_id, decision: job.decision });
    const permalink = taskLink(wiring.chat, row.thread, row.task_id);
    this.ctx.waitUntil(
      this.retry(
        async () => {
          const link = auditPermalink.safeParse(await permalink()).data ?? null;
          await (
            await wiring.workspace()
          ).recordApprovalAudit({
            workspaceId: job.workspaceId,
            orgId: wiring.orgId,
            id: row.id,
            at: now,
            actor: job.memberId,
            link,
            ...(row.call.kind === "mcp" && { connectionId: row.call.connectionId }),
            detail: {
              kind: "approval",
              decision: approve ? "approve" : "reject",
              channelId: row.thread.channelId,
              tool: auditToolName(
                row.call.kind === "browser"
                  ? `${row.call.tool}:${row.call.site}`
                  : row.call.kind === "page"
                    ? describePendingCall(row.call).tool
                    : row.call.tool,
              ),
              ...(row.call.kind === "mcp" &&
                row.call.copies && { count: approvedCalls(row.call).length }),
            },
          });
        },
        { maxAttempts: 3 },
      ).catch((error: unknown) => {
        logger.warn("audit.approval_failed", { ...fields, code: errorCode(error) });
      }),
    );
    await this.updateCard(decided, wiring, {
      kind: approve ? "approved" : "rejected",
      by: job.memberId,
      ...(grant === "saved" && { alwaysAllowed: true }),
    });
    const reply = { handled: false };
    try {
      const { state } = decided;
      if (state) {
        if (!approve && row.call.tool === "take_over_browser")
          await this.browser.close(row.task_id);
        await this.resume(decided, state, approve, wiring, () => {
          if (reply.handled) return;
          reply.handled = true;
          try {
            // Settle before cleanup or a restart can cause another notice.
            this.approvals.finish(row.id, approve ? "approved" : "rejected");
          } catch (error) {
            logger.warn("approval.reply_record.failed", { ...fields, code: errorCode(error) });
          }
        });
      }
    } catch (error) {
      const code = errorCode(error);
      if (!reply.handled) return this.settleInterruptedApproval(decided, code);
      logger.error("approval.resume.failed", { ...fields, code });
    }
    this.approvals.finish(row.id, approve ? "approved" : "rejected");
    await this.cleanUpApproval(row);
  }

  private async closeForRemovedMember(row: ApprovalRow, job: ApprovalJob, wiring: ThreadWiring) {
    const decided = this.approvals.decide(row.id, "rejected", job.memberId, Date.now());
    if (!decided) return this.answerStaleClick(row.id, job, wiring);
    this.approvals.finish(row.id, "rejected");
    await this.cleanUpApproval(row);
    await this.updateCard(decided, wiring, { kind: "rejected", by: job.memberId });
    await wiring.chat.postEphemeral(
      cardRef(row),
      job.memberId,
      `Carl didn't run it: <@${row.requester}> can no longer use Carl.`,
    );
  }

  private async settleInterruptedApproval(row: ApprovalRow, code = "interrupted") {
    const { id: approvalId, decided_by: memberId, status, thread } = row;
    const logger = agentLogger();
    const fields = { approvalId, workspaceId: thread.workspaceId, taskId: row.task_id };
    const rejected = status === "rejected";
    logger.warn("approval.resume.interrupted", { ...fields, code });
    // Settle before calling Slack so retries and subsequent clicks cannot run the call or repost.
    this.approvals.finish(approvalId, rejected ? "rejected" : "approved");
    try {
      if (memberId) {
        const chat = slackPlatform(this.env, agentConfig(this.env), logger, { orgId: row.org_id });
        await chat.postEphemeral(
          cardRef(row),
          memberId,
          rejected
            ? "I recorded your rejection. I couldn't finish the reply."
            : unconfirmedApproval,
        );
      }
    } catch (error) {
      if (!(error instanceof NotInstalledError))
        logger.warn("approval.interrupted_note.failed", { ...fields, code: errorCode(error) });
    }
    await this.cleanUpApproval(row);
  }

  /** Tells the job behind a run that its approval is settled, and posts what follows from that. */
  private async endJobWait(row: ApprovalRow, end: { done: boolean; limit?: string }) {
    // A run can ask again after its first approval, and then the job still waits.
    if (row.schedule_id === null || this.approvals.pendingFor(row.task_id).length) return;
    const { workspaceId } = row.thread;
    try {
      const workspace = await getAgentByName(this.env.WORKSPACE_AGENT, workspaceId);
      const occurrence = Number(row.task_id.split(":")[2]);
      const key = { workspaceId, scheduleId: row.schedule_id, occurrence };
      const notice = await workspace.endJobWait({ ...key, ...end });
      if (!notice) return;
      const chat = slackPlatform(this.env, agentConfig(this.env), agentLogger(), {
        orgId: row.org_id,
      });
      await chat.postMessage(row.thread, notice);
    } catch (error) {
      // The wait also ends by itself after the request's time is up.
      agentLogger().warn("job.wait.end_failed", { approvalId: row.id, code: errorCode(error) });
    }
  }

  private async cleanUpApproval(row: ApprovalRow) {
    await this.endJobWait(row, { done: false });
    try {
      await this.endBrowser(row.task_id);
      await this.clearResults(row.task_id);
    } catch (error) {
      agentLogger().warn("approval.results_cleanup.failed", {
        approvalId: row.id,
        workspaceId: row.thread.workspaceId,
        taskId: row.task_id,
        code: errorCode(error),
      });
    }
  }

  /** A button on an answered or expired request: only the member who pressed it hears why. */
  private async answerStaleClick(id: string, job: ApprovalJob, { chat }: ThreadWiring) {
    const fields = { approvalId: id, workspaceId: job.workspaceId };
    agentLogger().info("approval.duplicate", fields);
    const row = this.approvals.get(id);
    const text = row && staleClickText(row, job);
    if (!row || !text) return;
    try {
      await chat.postEphemeral(cardRef(row), job.memberId, text);
    } catch (error) {
      agentLogger().warn("approval.stale_note.failed", { ...fields, code: errorCode(error) });
    }
  }

  /** Runs the approved call. If it throws, the thread hears that it didn't finish. */
  private async approvedCall(
    row: ApprovalRow,
    state: SuspendedTask,
    wiring: ThreadWiring,
    signal: AbortSignal,
    onReplyPosted: () => void,
  ) {
    try {
      return await runApprovedCall(row, state, wiring, this.results, (call) =>
        this.browser.approved(this.browserContext(rowTask(row), wiring), call, signal),
      );
    } catch (error) {
      agentLogger().error("approval.call.threw", { approvalId: row.id, code: errorCode(error) });
      if (!(await this.postApprovalNote(row, wiring, approvedCallFailed))) throw error;
      onReplyPosted();
    }
  }

  private async postApprovalNote(
    row: ApprovalRow,
    { chat }: ThreadWiring,
    text: string,
    ref: ThreadRef = row.thread,
  ) {
    try {
      await chat.postMessage(ref, text);
      return true;
    } catch (error) {
      agentLogger().warn("approval.failure_note.failed", {
        approvalId: row.id,
        code: errorCode(error),
      });
      return false;
    }
  }

  private async expire(id: string, reason?: string) {
    const logger = agentLogger();
    const current = this.approvals.get(id);
    if (current && interruptedApproval(current)) return this.settleInterruptedApproval(current);
    const row = this.approvals.expire(id);
    if (current) {
      await this.endBrowser(current.task_id);
      await this.clearResults(current.task_id);
    }
    if (!row) {
      logger.info("approval.duplicate", { approvalId: id });
      return;
    }
    logger.info("approval.expired", { approvalId: id, taskId: row.task_id });
    const workspace = () => getAgentByName(this.env.WORKSPACE_AGENT, row.thread.workspaceId);
    this.activity.record(
      { id: row.task_id, memberId: row.requester, ref: row.thread },
      { workspace },
      row.org_id ?? undefined,
      { event: "expire" },
    );
    const wiring = await this.wireTask(this.env, row.thread.workspaceId);
    await this.updateCard(row, wiring, { kind: "expired" });
    const { tool } = describePendingCall(row.call);
    const wait = approvalWait(row.call).text;
    const text =
      reason ??
      (row.call.kind !== "browser"
        ? `The request to run ${slackToolName(tool)} expired after ${wait}, so Carl didn't run it.`
        : row.call.tool === "take_over_browser"
          ? `Nobody handed the browser back within ${wait}, so Carl closed it and stopped. Ask again to start over.`
          : `Nobody answered within ${wait}, so Carl closed the browser and stopped. Ask again to start over.`);
    await wiring.chat.postMessage(cardRef(row), text);
    await this.endJobWait(row, { done: false });
    if (row.call.kind === "browser")
      await this.sendReceipt(rowTask(row), { outcome: "done" }, wiring);
  }

  /** Deletes a task's stored results unless it waits on another approval. */
  private async clearResults(task: ApprovalRow["task_id"]) {
    if (!this.approvals.waitingTasks().includes(task)) await this.results.clear(task);
  }

  private async grantAlwaysAllow(row: ApprovalRow, job: ApprovalJob, wiring: ThreadWiring) {
    const call = row.call;
    // A grant is checked against one call's arguments, so a grouped card never saves one.
    if (call.kind !== "mcp" || call.copies) {
      await wiring.chat.postEphemeral(
        cardRef(row),
        job.memberId,
        "Always allow is only available for eligible connection tools.",
      );
      return false;
    }
    const outcome = await wiring
      .workspace()
      .then((workspace) =>
        workspace.grantAlwaysAllow({
          workspaceId: job.workspaceId,
          actor: { memberId: job.memberId, orgId: wiring.orgId },
          connectionId: call.connectionId,
          tool: call.tool,
          args: call.args,
          expiresAt: row.expires_at,
          id: row.id,
        }),
      )
      .catch((error: unknown) => {
        agentLogger().warn("approval.grant_failed", { approvalId: row.id, code: errorCode(error) });
        return "failed" as const;
      });
    // The click also approved this call, so a grant revoked since then doesn't cancel it.
    if (outcome === "saved" || outcome === "already_allowed" || outcome === "revoked")
      return outcome;
    if (outcome === "expired") {
      await this.expire(row.id);
      return false;
    }
    const messages = {
      admin_required: "Only a Slack workspace admin or owner can use Always allow.",
      hidden: "Always allow is hidden in this workspace.",
      unavailable: "Always allow is unavailable for this tool or connection.",
      failed: "Carl couldn't confirm that the setting was saved. This request is still pending.",
    };
    await wiring.chat.postEphemeral(cardRef(row), job.memberId, messages[outcome]);
    return false;
  }

  private async updateCard(
    row: ApprovalRow,
    { chat }: ThreadWiring,
    decision: Parameters<ThreadWiring["chat"]["updateApprovalCard"]>[3],
  ) {
    if (row.card_channel === null || row.card_ts === null) return;
    try {
      const card = { call: row.call, requester: row.requester, value: "" };
      const message = { channelId: row.card_channel, ts: row.card_ts };
      await chat.updateApprovalCard(row.thread.workspaceId, message, card, decision);
    } catch (error) {
      // The decision stands; only the message shows stale buttons.
      agentLogger().warn("approval.card.update_failed", {
        approvalId: row.id,
        code: errorCode(error),
      });
    }
  }

  /**
   * Continues the paused task from its stored state, with Slack's Stop button working. Each model
   * step reserves and settles again, so the member's spend limit applies to the rest of the task.
   */
  private async resume(
    row: ApprovalRow,
    state: SuspendedTask,
    approve: boolean,
    wiring: ThreadWiring,
    onReplyPosted: () => void,
  ) {
    const task = rowTask(row);
    const modelOverride = state.modelOverride ?? state.scheduleModel;
    let running: AbortSignal | undefined;
    let messageTs: string | undefined;
    if (row.schedule_id !== null)
      wiring.chat.observePosts(row.thread, (ts) => {
        messageTs ??= ts;
      });
    const outcome = await this.activity.track(
      task,
      wiring,
      { event: "resume" },
      () => running?.aborted === true,
      async () => {
        if (modelOverride && unavailableModel(modelOverride, wiring)) {
          if (row.schedule_id !== null) {
            await (
              await wiring.workspace()
            ).changeSchedule({
              workspaceId: row.thread.workspaceId,
              orgId: wiring.orgId,
              scheduleId: row.schedule_id,
              memberId: row.requester,
              isAdmin: false,
              action: "pause",
              unavailableModel: modelOverride,
            });
          }
          await wiring.chat.postPrivateMessage(
            row.thread,
            row.requester,
            `Carl stopped this run because model \`${modelOptionValue(modelOverride)}\` is unavailable.`,
          );
          onReplyPosted();
          return { outcome: "failed" };
        }
        if (await this.stopUnavailableApproval(row, state, wiring, onReplyPosted))
          return { outcome: "failed" };
        const proceed = async (signal: AbortSignal): Promise<TaskOutcome> => {
          const decision = approve
            ? await this.approvedCall(row, state, wiring, signal, onReplyPosted)
            : rejectedDecision(row.call);
          if (!decision) return { outcome: "failed" };
          // The note names recipients, so it goes wherever the approval message went.
          if (
            decision.notice &&
            (await this.postApprovalNote(row, wiring, decision.notice, cardRef(row)))
          )
            onReplyPosted();
          const resumed = {
            ...state,
            readUntrusted: state.readUntrusted || decision.untrusted,
            // After a rejection, an Always allow grant must not run a reworded version of the call.
            // A web page is outside content for a grant too.
            ...((!approve || row.call.kind === "browser") && { grantUntrusted: true }),
          };
          running = signal;
          return this.continueTask(row, resumed, decision, wiring, signal, onReplyPosted);
        };
        return this.whileRunning(async (signal) => {
          try {
            return await proceed(signal);
          } finally {
            // Before the receipt, so it holds the browser's cost.
            await this.endBrowser(row.task_id);
          }
        });
      },
    );
    if (running) await this.sendReceipt(task, outcome, wiring);
    await this.endJobWait(row, {
      done: outcome.outcome === "done",
      ...(outcome.outcome === "limit" && { limit: outcome.message }),
    });
    if (row.schedule_id !== null) {
      const { workspaceId, channelId } = row.thread;
      const prefix = `schedule:${row.schedule_id}:`;
      const occurrence = row.task_id.startsWith(prefix) ? row.task_id.slice(prefix.length) : "";
      const run = scheduleRunKey.safeParse({
        workspaceId,
        scheduleId: row.schedule_id,
        occurrence: /^\d+$/.test(occurrence) ? Number(occurrence) : undefined,
      });
      if (run.success) {
        if (outcome.outcome === "done") {
          try {
            await (
              await wiring.workspace()
            ).completeScheduleApproval({
              ...run.data,
              memberId: row.requester,
              orgId: row.org_id ?? undefined,
              messageTs,
            });
          } catch (error) {
            agentLogger().warn("schedule.unread.approval_failed", {
              ...run.data,
              approvalId: row.id,
              code: errorCode(error),
            });
          }
        }
        await this.deliverScheduleFollowers(
          wiring,
          { ...run.data, orgId: row.org_id ?? undefined, channelId },
          outcome,
        );
      }
    }
  }

  /**
   * Rechecks a scheduled run's connections before an approval resumes it. When the run can't go
   * on, the requester always hears why, whatever the schedule has already been told.
   */
  private async stopUnavailableApproval(
    row: ApprovalRow,
    { mcp }: SuspendedTask,
    wiring: ThreadWiring,
    onReplyPosted: () => void,
  ) {
    const scheduleId = row.schedule_id;
    if (scheduleId === null || !mcp?.connectionIds?.length) return false;
    let posted = false;
    try {
      const task = { ref: row.thread };
      const { failure } = await checkScheduleConnections(
        wiring,
        task,
        mcp.actor,
        mcp.connectionIds,
      );
      if (!failure) return false;
      await wiring.chat.postPrivateMessage(
        row.thread,
        row.requester,
        `Carl didn't continue this run because connection \`${failure.unavailableConnectionId}\` is unavailable.`,
      );
      posted = true;
      onReplyPosted();
      const key = scheduleOccurrence.parse({
        scheduleId,
        occurrence: Number(row.task_id.split(":")[2]),
      });
      await (
        await wiring.workspace()
      ).failScheduleApproval({
        ...key,
        workspaceId: row.thread.workspaceId,
        memberId: row.requester,
        outcome: "failed",
        pause: "connection_unavailable",
        ...failure,
      });
    } catch (error) {
      agentLogger().error("approval.check.threw", { approvalId: row.id, code: errorCode(error) });
      if (!posted) {
        if (
          row.status === "rejected" ||
          !(await this.postApprovalNote(row, wiring, approvedCallFailed))
        )
          throw error;
        onReplyPosted();
      }
    }
    return true;
  }

  private async continueTask(
    row: ApprovalRow,
    state: SuspendedTask,
    { result, copyResults }: Decision,
    wiring: ThreadWiring,
    signal: AbortSignal,
    onReplyPosted: () => void,
  ): Promise<TaskOutcome> {
    const { trigger, schedule_id: scheduleId } = row;
    // The stored messages already hold the schedule's notes; the tool to save new ones returns.
    let schedule: ScheduledRun | undefined;
    if (scheduleId !== null) {
      const lookup = { workspaceId: row.thread.workspaceId, scheduleId };
      const status = await (await wiring.workspace()).jobStatus(lookup);
      const job = status && jobRun(wiring, lookup, status.job, { ...status, last: false });
      schedule = scheduledRun(wiring, lookup, { notes: "", testRun: false, ...(job && { job }) });
    }
    const modelOverride = state.modelOverride ?? state.scheduleModel;
    const task: TaskInput = {
      id: row.task_id,
      ref: row.thread,
      memberId: row.requester,
      model: modelOverride ?? wiring.model,
      maxOutputTokens: wiring.maxOutputTokens,
      resume: { state, result, copyResults },
      capturePublicReply: scheduleId !== null || isApiTask(row.task_id),
      capturePrivateReply: isApiTask(row.task_id),
      ...(trigger ? { trigger, commands: carlCommands(trigger, wiring) } : {}),
      ...(schedule && { schedule }),
    };
    const context = {
      task,
      orgId: row.org_id ?? undefined,
      scheduleId: row.schedule_id ?? undefined,
      modelOverride,
    };
    const deps = {
      ...this.taskDeps(task, wiring, this.approvalsFor(context, wiring)),
      onReplyPosted,
      onReplyNoticeAttempted: onReplyPosted,
    };
    const { mcp } = state;
    if (state.kind !== "mcp" || !mcp) return runTask({ ...task, signal }, deps);
    return this.runMcp(
      {
        ...task,
        signal,
        text: trigger?.text ?? "",
        actor: mcp.actor,
        catalog: mcp.catalog,
        hint: mcp.hint,
        privateReply: mcp.privateReply,
        ...(mcp.connectionIds ? { connectionIds: mcp.connectionIds } : {}),
      },
      wiring,
      deps,
    );
  }

  /** A task's dependencies: the thread's wiring, its approvals (none for a test run) and this thread's sandbox. */
  private taskDeps(
    task: TaskInput,
    wiring: ThreadWiring,
    approvals?: ApprovalRequester,
  ): TaskDependencies {
    const analysis = wiring.analysis?.(this.name);
    return {
      ...wiring.deps,
      ...(approvals ? { approvals } : {}),
      ...(analysis ? { analysis } : {}),
      media: { ...wiring.media, store: this.media },
      // A test run changes nothing, so it gets no approvals and no pages.
      ...(approvals && wiring.pagesUrl && { pages: taskPageStore(task, wiring) }),
      // Buttons only answer a member's own Slack message: nobody waits on a scheduled or API run.
      ...(task.trigger?.trigger && !task.schedule && task.prompt === undefined
        ? {
            questions: this.questions.asker(wiring.chat, task.ref, task.memberId, this.name),
          }
        : {}),
      // Only a member's own message opens a browser: a scheduled or outside run has nobody to
      // approve an action or take over (ADR 0054).
      ...(approvals && task.trigger && !task.schedule && !isApiTask(task.id)
        ? this.browserBinding()
          ? { browser: this.browser.forTask(this.browserContext(task, wiring)) }
          : { browserUnavailable }
        : {}),
    };
  }

  private browserContext(
    task: Pick<TaskInput, "id" | "ref" | "memberId" | "trigger">,
    { chat, deps }: ThreadWiring,
  ): BrowserTaskContext {
    const { id, ref, memberId } = task;
    return {
      id,
      ref,
      memberId,
      request: task.trigger?.text ?? "",
      billing: deps.billing,
      announce: () => chat.postBrowserOpened(ref, memberId, JSON.stringify({ thread: this.name })),
    };
  }

  private approvalsFor(context: ApprovalContext, wiring: ThreadWiring): ApprovalRequester {
    return { request: (input) => this.requestApproval(context, wiring, input) };
  }

  /** Stores the paused task, posts the approval message and arms its expiry. */
  private async requestApproval(
    { task, orgId, scheduleId, modelOverride }: ApprovalContext,
    wiring: ThreadWiring,
    { call: asked, state }: { readonly call: PendingCall; readonly state: SuspendedTask },
  ) {
    const { chat } = wiring;
    const job = task.schedule?.job !== undefined;
    const call =
      job && asked.kind === "mcp" ? { ...asked, waitDays: jobLimits.approvalDays } : asked;
    const { id, expiresAt } = this.approvals.create({
      taskId: task.id,
      requester: task.memberId,
      orgId,
      thread: task.ref,
      trigger: task.trigger,
      scheduleId,
      call,
      state: modelOverride ? { ...state, modelOverride } : state,
      now: Date.now(),
    });
    await this.schedule(new Date(expiresAt), "expireApproval", { id });
    if (job && scheduleId !== undefined)
      await (
        await wiring.workspace()
      ).waitForJobApproval({
        workspaceId: task.ref.workspaceId,
        scheduleId,
        occurrence: Number(task.id.split(":")[2]),
        until: expiresAt,
      });
    // A private reply or a scheduled run (no member present) asks the member by DM.
    const direct =
      scheduleId !== undefined || state.mcp?.privateReply === true || changesPersonalSkill(call);
    const card = {
      call,
      requester: task.memberId,
      value: JSON.stringify({ thread: this.name, id }),
      ...(call.kind === "mcp" &&
        !call.copies &&
        (await wiring
          .workspace()
          .then((workspace) =>
            workspace.offerAlwaysAllow({
              workspaceId: task.ref.workspaceId,
              actor: { memberId: task.memberId, orgId },
              connectionId: call.connectionId,
              tool: call.tool,
              args: call.args,
            }),
          )
          .catch((error: unknown) => {
            agentLogger().warn("approval.offer_failed", { approvalId: id, code: errorCode(error) });
            return false;
          })) && { offerAlwaysAllow: true }),
    };
    const posted = await chat.postApprovalCard(task.ref, card, direct ? task.memberId : undefined);
    this.approvals.setCard(id, posted.channelId, posted.ts);
    const { tool, connection } = describePendingCall(call);
    const cardLink = taskLink(
      chat,
      { ...task.ref, channelId: posted.channelId, threadTs: posted.ts },
      task.id,
    );
    this.activity.record(
      task,
      wiring,
      orgId,
      {
        event: "waiting",
        tool: call.kind === "mcp" ? tool : call.tool,
        connection: connection ?? null,
        link: null,
      },
      cardLink,
    );
    agentLogger().info("approval.requested", {
      approvalId: id,
      taskId: task.id,
      tool: call.tool,
      ...(call.kind === "mcp" ? { connectionId: call.connectionId } : {}),
    });
  }

  // Slack attaches the viewed channel to most DMs; otherwise use the last one it reported for
  // this member in this workspace. Never used outside a one-to-one DM with the member.
  private async withViewedChannel(message: InboundMessage): Promise<InboundMessage> {
    const { trigger, channelId, viewedChannelId, workspaceId, userId } = message;
    if (trigger !== "direct" || !channelId.startsWith("D") || viewedChannelId) return message;
    try {
      const workspace = await getAgentByName(this.env.WORKSPACE_AGENT, workspaceId);
      const viewed = await workspace.viewedChannel(workspaceId, userId);
      return viewed ? { ...message, viewedChannelId: viewed } : message;
    } catch (error) {
      agentLogger().warn("slack.viewed_channel.lookup_failed", {
        workspaceId,
        code: errorCode(error),
      });
      return message;
    }
  }

  private async runMcp(
    input: Parameters<typeof runMcpTask>[0],
    wiring: ThreadWiring,
    deps: TaskDependencies,
  ): Promise<TaskOutcome> {
    const { mcp } = wiring;
    if (!mcp) return { outcome: "done" };
    let finished;
    try {
      // An API request has no member present, so it gets one budget and no helpers (ADR 0056).
      finished = await runMcpTask(isApiTask(input.id) ? input : { ...input, helpers: true }, {
        ...deps,
        callTool: mcp.call,
        searchTools: mcp.search,
        results: this.results,
      });
    } finally {
      // Stored results are task working memory, whether the task succeeded, failed or stopped.
      // A task waiting for an approval keeps them until the approval is decided or expires.
      if (finished?.outcome.outcome !== "waiting") await this.results.clear(input.id);
    }
    const { outcome, reconnect } = finished;
    // After the reply, so a search never waits on a server's tool list.
    this.ctx.waitUntil(
      mcp.refresh().catch((error: unknown) => {
        deps.logger.warn("mcp.tools.refresh_failed", { taskId: input.id, code: errorCode(error) });
      }),
    );
    if (!reconnect.length || input.signal?.aborted) return outcome;
    const update = await selectMcpTools(wiring, {
      actor: input.actor,
      connectionIds: reconnect,
      taskId: input.id,
    });
    if (update?.notices.length)
      await replyPrivately(deps.chat, input.ref, input.memberId, update.notices.join("\n"));
    return outcome;
  }

  /**
   * A task may start only while Carl isn't paused, on a working plan, and on its own key only once
   * a key is saved.
   */
  private async admitted(wiring: ThreadWiring, ref: ThreadRef, member: MemberId) {
    // The operator kill-switch: nothing is reserved, so nothing is charged.
    if (carlPaused(this.env)) {
      agentLogger().info("task.paused", { workspaceId: ref.workspaceId });
      await wiring.deps.chat.postMessage(ref, pausedMessage);
      return false;
    }
    const admission = await (await wiring.workspace()).admit(ref.workspaceId);
    if (admission.kind === "ok") return true;
    if (admission.kind === "not_installed") throw new NotInstalledError();
    const message =
      admission.kind === "plan_inactive" ? planMessage(wiring.deps.topUpUrl) : noKeyMessage;
    await replyPrivately(wiring.deps.chat, ref, member, message, privateRefusal);
    return false;
  }

  /**
   * After a hosted task, its receipt goes to the member who asked, as a message only they see.
   * It is never posted in the thread, and a failure to send it never fails the task. Scheduled
   * runs have no member present, so they only appear in the receipts list in App Home.
   */
  private async sendReceipt(
    task: Pick<TaskInput, "id" | "ref" | "memberId" | "prompt">,
    outcome: TaskOutcome,
    wiring: ThreadWiring,
  ) {
    if (outcome.outcome === "waiting" || task.prompt !== undefined) return;
    const { ref, memberId, id } = task;
    try {
      const receipt = await (
        await wiring.workspace()
      ).taskReceipt({ workspaceId: ref.workspaceId, taskId: id });
      if (receipt) await wiring.chat.postEphemeral(ref, memberId, receiptText(receipt));
    } catch (error) {
      agentLogger().warn("receipt.failed", { taskId: id, code: errorCode(error) });
    }
  }

  private async executeTask(
    task: TaskInput & { readonly text: string },
    wiring: ThreadWiring,
    options: TaskOptions = {},
  ): Promise<TaskOutcome> {
    const { scheduleId, permalink } = options;
    const outcome = await this.activity.track(
      task,
      wiring,
      {
        event: "start",
        kind: task.schedule?.testRun
          ? "test"
          : scheduleId
            ? "schedule"
            : isApiTask(task.id)
              ? "api"
              : "message",
        scheduleId: scheduleId ?? null,
        channelId: task.ref.channelId,
      },
      () => task.signal?.aborted === true,
      async () => {
        try {
          return await this.dispatchTask(task, wiring, options);
        } finally {
          // Before the receipt, so it holds the browser's cost.
          await this.endBrowser(task.id);
        }
      },
      permalink,
    );
    await this.sendReceipt(task, outcome, wiring);
    return outcome;
  }

  private async dispatchTask(
    task: TaskInput & { readonly text: string },
    wiring: ThreadWiring,
    options: TaskOptions = {},
  ): Promise<TaskOutcome> {
    const { mcp, orgId, coding } = wiring;
    const { route, scheduleId, modelOverride, onRunnerStart } = options;
    const reference =
      coding &&
      !task.schedule?.githubPayload &&
      !task.schedule?.slackPayload &&
      !task.schedule?.watchPayload &&
      !task.schedule?.job &&
      startsCodingTask(task)
        ? parseGitHubReference(task.text)
        : undefined;
    const { ref, memberId, id } = task;
    const trigger = task.trigger && (await this.withViewedChannel(task.trigger));
    const routed = trigger ? { ...task, trigger } : task;
    const approvals = this.approvalsFor({ task: routed, orgId, scheduleId, modelOverride }, wiring);
    // A test run never waits: the calls it would wait on are refused.
    const deps = this.taskDeps(routed, wiring, task.schedule?.testRun ? undefined : approvals);
    if (mcp && (route || (!reference && task.prompt === undefined))) {
      const actor = route?.actor ?? { memberId: task.memberId, orgId };
      const selected =
        route?.selection ??
        (await selectMcpTools(wiring, {
          actor,
          taskId: id,
          text: task.text,
        }));
      if (selected) {
        if (selected.notices.length)
          await replyPrivately(deps.chat, ref, memberId, selected.notices.join("\n"));
        const connectionIds = route?.connectionIds ?? selected.connectionIds;
        const catalog = selected.catalog.filter(
          ({ connectionId }) => !connectionIds || connectionIds.includes(connectionId),
        );
        // The named connections that are usable: those with allowed tools.
        const hint = catalog.filter(({ connectionId }) =>
          selected.tools.some((tool) => tool.connectionId === connectionId),
        );
        if (catalog.length && (hint.length || !selected.selected)) {
          onRunnerStart?.();
          return this.runMcp(
            {
              ...task,
              actor,
              catalog,
              hint: hint.map(({ name }) => name),
              privateReply: selected.private,
              ...(connectionIds ? { connectionIds } : {}),
            },
            wiring,
            deps,
          );
        }
        // A named service that can't be used already got its notice.
        if (selected.selected && !route) return { outcome: "done" };
      }
    }
    if (route) {
      await replyPrivately(deps.chat, ref, memberId, "This task's MCP connection is unavailable.");
      return { outcome: "done" };
    }
    onRunnerStart?.();
    if (coding && reference) {
      return (
        (await runCodeTask(
          { ...task, orgId: coding.orgId, reference },
          { ...wiring.deps, ...coding, workspace: () => coding.workspace(this.name) },
        )) ?? { outcome: "done" }
      );
    }
    return runTask(routed, deps);
  }
}
