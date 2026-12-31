import type { MemberId } from "@carl/core";
import { SlackAPIClient } from "slack-web-api-client";
import type { AnyMessageBlock, SectionBlock } from "slack-web-api-client";
import { openDm, slackCall } from "./client.js";
import { escapeSlack } from "./escape.js";
import { channelLearningIntro } from "./knowledge-copy.js";
import { ONBOARDING_ACTIONS, connectButtons, learningChannelPicker } from "./onboarding.js";

interface WelcomeDm {
  readonly botToken: string;
  readonly installerUserId: MemberId;
  readonly teamName?: string;
  readonly dashboardUrl?: string;
  /** Self-host only: admins can save model keys in App Home. */
  readonly homeModelKeys?: boolean;
  readonly channelLearning?: boolean;
  readonly connections?: boolean;
  readonly coding?: boolean;
}

const chatUsage = "DM me a question, or tag @Carl in a thread to get a summary or draft a reply.";
const codingUsage = "Tag @Carl with a GitHub issue link to ask me to open a pull request.";
const pickChannels =
  "*Pick the channels I should learn from.* I read only the public channels you choose here, plus any channel someone invites me to. I join quietly and never post there. You can change this later in my App Home.";
const connectTool =
  "*Connect a tool* so I can use it for your team. I'll send you a link to finish in the browser.";

/** Carl's first message: the installer picks channels and connects a tool from here. */
export function welcomeMessage({
  installerUserId,
  teamName,
  dashboardUrl,
  homeModelKeys = false,
  channelLearning = true,
  connections = true,
  coding = true,
}: Omit<WelcomeDm, "botToken">) {
  const greeting = teamName
    ? `Hi <@${installerUserId}>! Carl is set up in *${escapeSlack(teamName)}*.`
    : `Hi <@${installerUserId}>! Carl is set up.`;
  const usage = coding ? `${chatUsage} ${codingUsage}` : chatUsage;
  const setup =
    dashboardUrl === undefined
      ? homeModelKeys
        ? "You can change the model and its API key in my App Home."
        : undefined
      : `<${dashboardUrl}|Add credits in your dashboard> to get started.`;
  const section = (text: string): SectionBlock => ({
    type: "section",
    text: { type: "mrkdwn", text },
  });
  const blocks: AnyMessageBlock[] = [
    section(`${greeting}\n\n${usage}`),
    ...(channelLearning
      ? [
          {
            ...section(pickChannels),
            accessory: learningChannelPicker(ONBOARDING_ACTIONS.channels),
          },
          {
            type: "context",
            elements: [{ type: "mrkdwn", text: channelLearningIntro() }],
          } satisfies AnyMessageBlock,
        ]
      : []),
    ...(connections
      ? [
          section(connectTool),
          { type: "actions", elements: connectButtons() } satisfies AnyMessageBlock,
        ]
      : []),
    ...(setup === undefined ? [] : [section(setup)]),
  ];
  const text = [
    greeting,
    usage,
    ...(channelLearning ? [pickChannels] : []),
    ...(connections ? [connectTool] : []),
    ...(setup === undefined ? [] : [setup]),
  ].join("\n\n");
  return { text, blocks };
}

/** `onPost` runs just before the message is sent: a failure before it means nothing was posted. */
export async function sendWelcomeDm({ botToken, ...welcome }: WelcomeDm, onPost?: () => void) {
  const client = new SlackAPIClient(botToken, { retryHandlers: [] });
  const channelId = await openDm(client, welcome.installerUserId);
  const { text, blocks } = welcomeMessage(welcome);
  onPost?.();
  await slackCall("chat.postMessage", () =>
    client.chat.postMessage({
      channel: channelId,
      text,
      blocks,
      unfurl_links: false,
      unfurl_media: false,
    }),
  );
}

/** One DM from the bot, for example a billing notice to the member who installed Carl. */
export async function sendDirectMessage(botToken: string, member: MemberId, text: string) {
  const client = new SlackAPIClient(botToken, { retryHandlers: [] });
  const channelId = await openDm(client, member);
  await slackCall("chat.postMessage", () =>
    client.chat.postMessage({ channel: channelId, text, unfurl_links: false, unfurl_media: false }),
  );
}
