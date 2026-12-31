import { BROWSER_ACTIONS, liveBrowserModal } from "@carl/slack";
import { getAgentByName } from "agents";
import { z } from "zod";
import { threadRef } from "../job.js";
import { slackPlatform } from "../wiring/slack.js";
import { buttonJson, readField, threadName } from "./payloads.js";
import { acknowledged } from "./types.js";
import type { InteractionRoute } from "./types.js";

const buttonValue = buttonJson.pipe(z.object({ thread: threadName }));

const answers = {
  closed: "This browser is already closed.",
  refused: "Only the member who asked Carl can watch or control this browser.",
  soon: "Carl hands you the browser at its next step, with a message in this thread. If Carl is waiting for your approval, answer that first.",
};

/**
 * Watch and Take control on a live browser (ADR 0054). Slack's signed payload says who clicked,
 * and the thread checks that it is the member who asked. The link goes into a modal, which only
 * that member sees. It is never logged or stored.
 */
export const browserRoute: InteractionRoute = {
  prefix: BROWSER_ACTIONS.prefix,
  handle(payload, context) {
    if (payload.type !== "block_actions") return Promise.resolve(acknowledged());
    const [action] = payload.actions;
    const id = action?.action_id;
    if (id !== BROWSER_ACTIONS.watch && id !== BROWSER_ACTIONS.control)
      return Promise.resolve(acknowledged());
    const { thread } = readField(buttonValue, action?.value);
    const [workspace, channel, ts] = thread.split(":").map(decodeURIComponent);
    // The thread's name starts with its workspace, so a click can't reach another one.
    readField(z.literal(payload.team.id), workspace);
    const ref = readField(threadRef, {
      workspaceId: workspace,
      channelId: channel,
      threadTs: ts,
    });
    const control = id === BROWSER_ACTIONS.control;
    context.later("browser.link_failed", async () => {
      const slack = slackPlatform(context.env, context.config, context.logger);
      const agent = await getAgentByName(context.env.THREAD_AGENT, thread);
      const link = await agent.browserLink({ member: payload.user.id, control });
      if (link.kind !== "link") {
        await slack.postEphemeral(ref, payload.user.id, answers[link.kind]);
        return;
      }
      const view = liveBrowserModal(link.url, control);
      if (!(await slack.openModal(ref.workspaceId, payload.trigger_id, view)))
        await slack.postEphemeral(ref, payload.user.id, "The link took too long. Press it again.");
    });
    return Promise.resolve(acknowledged());
  },
};
