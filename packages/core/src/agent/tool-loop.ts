import { isStepCount, streamText } from "ai";
import type { ModelMessage, StepResult, ToolCallRepairFunction, ToolSet } from "ai";
import { withAbort } from "../abort.js";
import { ProviderBusyError, UpstreamError, ValidationError } from "../errors.js";
import type { TaskDependencies, TaskInput } from "./task.js";
import { cachedRequest, promptCache, threadSessionId } from "./prompt-cache.js";
import { BusyRetry, isProviderBusy, sleep } from "./provider-busy.js";
import { StoppedSpend, tokenCount } from "./stopped-spend.js";
import { estimateInput, upstreamFields } from "./task-helpers.js";
import { withWorkspaceInstructions } from "./workspace-instructions.js";

export interface ToolLoopOptions<Result> {
  readonly instructions: string;
  readonly tools: ToolSet;
  readonly toolEstimate: string;
  /** Read before every step, like the tools: opening a browser moves both limits. */
  readonly maxSteps: number;
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly providerRetries: number;
  readonly logPrefix: string;
  readonly limitMessage: string;
  readonly modelError: string;
  readonly complete: (step: StepResult<ToolSet>) => Result | undefined;
  readonly repairToolCall?: ToolCallRepairFunction<ToolSet>;
  /** Runs after each step's reservation and before its model call. */
  readonly onStepReserved?: () => Promise<void>;
  /** Receives the model's text as it streams. */
  readonly onTextDelta?: (text: string) => Promise<void>;
  /** Releases, instead of charging in full, a failed step whose provider reported no usage. */
  readonly releaseFailedSteps?: boolean;
  /** Steps used so far: a resumed task starts from it, and the loop counts each step in it. */
  readonly progress?: { stepsUsed: number };
}

export async function runToolLoop<Result>(
  task: TaskInput,
  deps: TaskDependencies,
  messages: ModelMessage[],
  options: ToolLoopOptions<Result>,
): Promise<Result | undefined> {
  const { signal } = options;
  const { billing, models, quote, clock, logger } = deps;
  const { maxOutputTokens, memberId, ref, id, signal: stop } = task;
  let retriesLeft = options.providerRetries;
  const busy = new BusyRetry();
  let busyWait = 0;
  const sessionId = await threadSessionId(ref);
  const progress = options.progress ?? { stepsUsed: 0 };
  const instructions = withWorkspaceInstructions(options.instructions, deps.workspaceInstructions);
  for (
    let step = progress.stepsUsed;
    step < options.maxSteps && clock() < options.deadline;
    step++
  ) {
    signal.throwIfAborted();
    if (busyWait) {
      // After the failed step's hold was released, so a waiting task holds no credits.
      await (deps.sleep ?? sleep)(busyWait, signal);
      busyWait = 0;
    }
    progress.stepsUsed = step + 1;
    const { model, spec, stoppedUsage } = await models.resolve(ref.workspaceId, task.model);
    const { tools, toolEstimate } = options;
    const cache = promptCache(spec, sessionId);
    const inputTokensEstimate = estimateInput(instructions, messages, toolEstimate);
    const maxCost = quote(spec, { inputTokensEstimate, maxOutputTokens });
    const reservation = await billing.reserve({
      workspaceId: ref.workspaceId,
      memberId,
      taskId: id,
      kind: "model",
      maxCost,
      modelSpec: spec,
    });
    const invocation = new StoppedSpend(spec, inputTokensEstimate, stoppedUsage);
    const stepAbort = new AbortController();
    let busyFailure = false;
    let final;
    try {
      await options.onStepReserved?.();
      signal.throwIfAborted();
      const result = streamText({
        model,
        ...cachedRequest(cache, instructions, tools, messages),
        ...(cache.providerOptions ? { providerOptions: cache.providerOptions } : {}),
        stopWhen: isStepCount(1),
        maxOutputTokens,
        maxRetries: 0,
        include: invocation.include,
        ...(options.repairToolCall ? { repairToolCall: options.repairToolCall } : {}),
        abortSignal: AbortSignal.any([signal, stepAbort.signal]),
        onLanguageModelCallStart: () => {
          invocation.started = true;
        },
        onLanguageModelCallEnd: (event) => {
          invocation.usage = event.usage;
        },
        onError: ({ error }) => {
          logger.error(`${options.logPrefix}.model.failed`, {
            taskId: id,
            ...upstreamFields(error),
          });
        },
      });
      final = await withAbort(signal, async () => {
        for await (const part of result.stream) {
          if (part.type === "error") {
            throw new UpstreamError(options.modelError, {
              cause: part.error,
            });
          }
          if (part.type === "abort") throw new ValidationError(options.limitMessage);
          if (part.type === "raw" || part.type === "text-delta") invocation.observe(part);
          if (part.type === "text-delta") await options.onTextDelta?.(part.text);
        }
        if ((await result.finishReason) === "error") {
          throw new UpstreamError(options.modelError);
        }
        const usage = await result.usage;
        invocation.usage = usage;
        // Numbers only. Field names avoid "token", which the logger redacts.
        logger.info(`${options.logPrefix}.model.usage`, {
          taskId: id,
          input: usage.inputTokens,
          output: usage.outputTokens,
          cacheRead: usage.inputTokenDetails.cacheReadTokens,
          cacheWrite: usage.inputTokenDetails.cacheWriteTokens,
        });
        return result.finalStep;
      });
    } catch (error) {
      // A busy provider (rate limit, quota, overload) gets a few tries with backoff. The retry
      // doesn't use up a step, and a call that produced nothing is released, not charged.
      if (!signal.aborted && !invocation.hasOutput && isProviderBusy(error)) {
        busyFailure = true;
        const wait = busy.next(error, options.deadline - clock());
        logger.warn(`${options.logPrefix}.model.busy`, {
          taskId: id,
          waitMs: wait ?? null,
          ...upstreamFields(error instanceof UpstreamError ? error.cause : error),
        });
        if (wait === undefined) throw new ProviderBusyError({ cause: error });
        busyWait = wait;
        progress.stepsUsed = step;
        step--;
        continue;
      }
      // Provider hiccups (timeouts, 5xx) are common; retry the step instead of ending the task.
      if (!(error instanceof UpstreamError) || retriesLeft === 0 || signal.aborted) throw error;
      retriesLeft--;
      logger.warn(`${options.logPrefix}.model.retry`, { taskId: id, retriesLeft });
      continue;
    } finally {
      stepAbort.abort();
      if (
        !invocation.started ||
        // A provider error before any output or usage was never billed. An abort may have been.
        ((options.releaseFailedSteps || busyFailure) &&
          !final &&
          invocation.usage === undefined &&
          !invocation.hasOutput &&
          !signal.aborted &&
          !stop?.aborted)
      ) {
        await billing.release(reservation.id);
      } else if (stop?.aborted) {
        await invocation.settle(reservation, maxOutputTokens, deps);
      } else {
        const { usage } = invocation;
        let actual = maxCost;
        if (usage?.inputTokens !== undefined && usage.outputTokens !== undefined) {
          try {
            actual = quote(spec, { usage });
          } catch (error) {
            logger.warn(`${options.logPrefix}.model.usage_unpriced`, {
              taskId: id,
              ...upstreamFields(error),
            });
          }
        }
        await billing.settle(reservation.id, actual, tokenCount(usage));
      }
    }
    signal.throwIfAborted();
    messages.push(...final.response.messages);
    const completed = options.complete(final);
    if (completed !== undefined) return completed;
    if (!final.toolCalls.length) return;
  }
  throw new ValidationError(options.limitMessage);
}
