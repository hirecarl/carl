import { channelLearningIntro } from "../knowledge-copy.js";
import type { HomeSection } from "./view.js";

/** What the intro says about public channel learning. Omitted when learning is off. */
export interface HomeLearning {
  readonly ideas: boolean;
  /** The channels an admin chose. Admins only: members do not see the picker. */
  readonly channels?: readonly string[] | undefined;
}

export function introSection(mascotUrl: string, learning?: HomeLearning): HomeSection {
  return [
    {
      type: "header",
      text: { type: "plain_text", text: "Hey, I’m Carl" },
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: "I’m your AI coworker. Here’s how to work with me." },
      accessory: { type: "image", image_url: mascotUrl, alt_text: "Portrait of Carl" },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: [
          ":speech_balloon: *DM me* in *Messages* like you’d message a coworker.",
          ":mega: *Mention `@Carl`* in any channel I’m in. I read the thread first, or the recent channel messages if you start a new one.",
          ":paperclip: *Attach a file* and tell me what to do with it. I can read text, CSV, TSV, PDFs, Excel files and supported images.",
          ":link: *Paste a Slack link* from the same channel and I’ll read that message too.",
          ":hammer_and_wrench: *Send me a GitHub issue link* and I’ll open a pull request for it.",
          ":brain: *Tell me what to remember:* `@Carl remember that our fiscal year starts in April`. Send `memory` to see, edit or delete what I’ve saved. Facts stay in the conversation where you saved them.",
        ].join("\n\n"),
      },
    },
    ...(learning
      ? [
          {
            type: "context" as const,
            elements: [{ type: "mrkdwn" as const, text: channelLearningIntro(learning.ideas) }],
          },
        ]
      : []),
  ];
}
