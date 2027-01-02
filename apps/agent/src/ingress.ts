import { SignatureError, ValidationError } from "@carl/core";
import type { WorkspaceId } from "@carl/core";
import { parseSlackEvent, readSlackRetry, verifySignature } from "@carl/slack";
import { getAgentByName } from "agents";
import { Hono } from "hono";
import { githubWebhooks } from "./github-webhooks.js";
import { mascotUrl, publishHome } from "./home-tab.js";
import { routeInteraction } from "./interactivity/router.js";
import { isCodingMessage, queueJob, threadAgentName, withinAckBudget } from "./job.js";
import { mcpRoutes } from "./mcp/routes.js";
import { pagesHost } from "./pages/routes.js";
import { publicApi } from "./public-api/routes.js";
import { scheduleWebhooks } from "./schedule-webhooks.js";
import { welcomeSelfHost } from "./self-host-welcome.js";
import { recordSetupEvent, setupEventWorkspace } from "./setup-events.js";
import { setup } from "./setup.js";
import { agentConfig, agentLogger, errorCode } from "./wiring/config.js";
import { modeServices } from "./wiring/mode.js";
import { slackPlatform } from "./wiring/slack.js";

const noRetry = { "x-slack-no-retry": "1" };
// Leave time for the fallback queue send before Slack's acknowledgement deadline.
const slackScheduleLookupBudgetMs = 500;

export const ingress = new Hono<{ Bindings: Env }>();
// First: the address for pages never answers Slack, setup, MCP or API requests.
ingress.use(pagesHost);
ingress.route("/", setup);
ingress.route("/", mcpRoutes);
ingress.route("/", scheduleWebhooks);
ingress.route("/", githubWebhooks);
ingress.route("/v1", publicApi);

async function readSignedBody(request: Request, secret: string) {
  const body = new TextDecoder().decode(await request.arrayBuffer());
  await verifySignature(body, request.headers, secret);
  return body;
}

ingress.onError((error, context) => {
  if (error instanceof SignatureError) return context.text("Invalid signature", 401, noRetry);
  if (error instanceof ValidationError || error instanceof SyntaxError) {
    return context.text("Invalid Slack request", 400, noRetry);
  }
  agentLogger().error("slack.request.failed", { code: errorCode(error) });
  return context.text("Carl is temporarily unavailable", 503);
});

ingress.post("/slack/events", recordSetupEvent, async (context) => {
  const startedAt = Date.now();
  const config = agentConfig(context.env);
  const rawBody = await readSignedBody(context.req.raw, config.SLACK_SIGNING_SECRET);
  const payload: unknown = JSON.parse(rawBody);
  const event = parseSlackEvent(payload);
  if (event.kind === "challenge") return context.text(event.challenge);
  if (config.CARL_MODE === "selfhost") context.set("setupEvent", setupEventWorkspace(payload));

  const logger = agentLogger(config.LOG_LEVEL);
  const slack = () => slackPlatform(context.env, config, logger);
  // Agent surface events do small Durable Object and Slack calls after the acknowledgement.
  const later = (name: string, workspaceId: WorkspaceId, work: () => Promise<unknown>) => {
    context.executionCtx.waitUntil(
      work().catch((error: unknown) => {
        logger.warn(name, { workspaceId, code: errorCode(error) });
      }),
    );
    return context.text("OK");
  };
  if (
    config.CARL_MODE === "selfhost" &&
    (event.kind === "home_opened" || event.kind === "messages_opened")
  ) {
    context.executionCtx.waitUntil(welcomeSelfHost(context.env, config, logger, event));
  }
  if (event.kind === "home_opened") {
    const home = { env: context.env, config, logger, mascotUrl: mascotUrl(context.req.url) };
    return later("slack.home.failed", event.workspaceId, () =>
      publishHome(home, event.workspaceId, event.userId),
    );
  }
  if (event.kind === "context_changed") {
    const { workspaceId, userId, viewedChannelId } = event;
    return later("slack.context.failed", workspaceId, async () => {
      const workspace = await getAgentByName(context.env.WORKSPACE_AGENT, workspaceId);
      await workspace.recordViewedChannel(workspaceId, userId, viewedChannelId);
    });
  }
  if (event.kind === "messages_opened") {
    const { workspaceId, userId, channelId, viewedChannelId } = event;
    return later("slack.prompts.failed", workspaceId, async () => {
      const workspace = await getAgentByName(context.env.WORKSPACE_AGENT, workspaceId);
      if (viewedChannelId) {
        await workspace.recordViewedChannel(workspaceId, userId, viewedChannelId);
      }
      const viewed = viewedChannelId ?? (await workspace.viewedChannel(workspaceId, userId));
      if (!(await workspace.claimSuggestedPrompts(workspaceId, userId, viewed))) return;
      await slack().setSuggestedPrompts(workspaceId, channelId, viewed);
    });
  }
  if (event.kind === "session_stopped") {
    const { ref, userId } = event;
    return later("slack.stop.failed", ref.workspaceId, async () => {
      const workspace = await getAgentByName(context.env.WORKSPACE_AGENT, ref.workspaceId);
      if (!(await workspace.mayUseCarl(ref.workspaceId, userId))) return;
      const thread = await getAgentByName(context.env.THREAD_AGENT, threadAgentName(ref));
      const stopped = await thread.stop(ref);
      logger.info("slack.event.stopped", { workspaceId: ref.workspaceId, stopped });
    });
  }
  if (event.kind === "lifecycle") {
    const fields = {
      type: event.type,
      eventId: event.eventId,
      workspaceId: event.workspaceId,
    };
    logger.info("slack.event.lifecycle", fields);
    const { removeInstallation } = modeServices(context.env, config);
    if (event.revokesBot) {
      try {
        await withinAckBudget(
          () => removeInstallation(event.workspaceId, event.occurredAt),
          startedAt,
        );
      } catch (error) {
        logger.error("slack.event.lifecycle_failed", { ...fields, code: errorCode(error) });
        return context.text("Carl is temporarily unavailable", 503);
      }
    }
  }
  const observation =
    config.CARL_CHANNEL_LEARNING && "observation" in event ? event.observation : undefined;
  const scheduleMessage = "scheduleMessage" in event ? event.scheduleMessage : undefined;
  const source = event.kind === "message" ? event.message : (observation ?? scheduleMessage);
  if (source) {
    const retryNum = readSlackRetry(context.req.raw.headers).number;
    const { eventId, workspaceId } = source;
    try {
      const queue = context.env.CARL_JOBS;
      const enqueueRepliesAndKnowledge = async () => {
        const allowed =
          observation &&
          (config.CARL_MODE === "selfhost" ||
            (await modeServices(context.env, config).learningAllowed(workspaceId)));
        const message =
          event.kind === "message"
            ? queueJob.parse({ kind: "message", eventId, retryNum, message: event.message })
            : undefined;
        const knowledge = allowed
          ? queueJob.parse({ kind: "knowledge", ...observation, retryNum })
          : undefined;
        if (!message && !knowledge) return false;
        // Hosted coding jobs run for minutes, so they get their own queue and consumers.
        const coding =
          event.kind === "message" && isCodingMessage(event.message)
            ? context.env.CARL_CODING_JOBS
            : undefined;
        const jobs = [...(message && !coding ? [message] : []), ...(knowledge ? [knowledge] : [])];
        const [job] = jobs;
        await Promise.all([
          coding && message ? coding.send(message) : undefined,
          jobs.length > 1
            ? queue.sendBatch(jobs.map((body) => ({ body })))
            : job && queue.send(job),
        ]);
        return true;
      };
      const enqueueSlackSchedule = async () => {
        if (!scheduleMessage) return;
        try {
          const active = await withinAckBudget(
            async () => {
              const workspace = await getAgentByName(context.env.WORKSPACE_AGENT, workspaceId);
              return workspace.hasActiveSlackSchedule(workspaceId, scheduleMessage.channelId);
            },
            startedAt,
            slackScheduleLookupBudgetMs,
          );
          if (!active) return;
        } catch (error) {
          logger.warn("schedule.slack.lookup_failed", {
            workspaceId,
            eventId,
            code: errorCode(error),
          });
        }
        await queue.send(queueJob.parse({ kind: "slack_schedule", ...scheduleMessage }));
      };
      const [accepted] = await withinAckBudget(
        () => Promise.all([enqueueRepliesAndKnowledge(), enqueueSlackSchedule()]),
        startedAt,
      );
      if (accepted)
        logger.info("slack.event.accepted", {
          eventId,
          workspaceId,
          retryNum,
          ack_ms: Date.now() - startedAt,
        });
    } catch (error) {
      logger.error("slack.event.enqueue_failed", {
        eventId,
        workspaceId,
        retryNum,
        code: errorCode(error),
      });
      return context.text("Carl is temporarily unavailable", 503);
    }
  }
  return context.text("OK");
});

ingress.post("/slack/interactivity", async (context) => {
  const startedAt = Date.now();
  const config = agentConfig(context.env);
  const body = await readSignedBody(context.req.raw, config.SLACK_SIGNING_SECRET);
  const payload: unknown = JSON.parse(new URLSearchParams(body).get("payload") ?? "");
  const logger = agentLogger(config.LOG_LEVEL);
  return routeInteraction(payload, {
    env: context.env,
    config,
    logger,
    mascotUrl: mascotUrl(context.req.url),
    startedAt,
    later: (name, work) => {
      context.executionCtx.waitUntil(
        work().catch((error: unknown) => {
          logger.warn(name, { code: errorCode(error) });
        }),
      );
    },
  });
});
