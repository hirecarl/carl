import type { AnyMessageBlock, ModalView } from "slack-web-api-client";

/** The live browser's buttons, and their interactivity route's prefix. */
export const BROWSER_ACTIONS = {
  prefix: "browser:",
  watch: "browser:watch",
  control: "browser:control",
  opened: "browser:opened",
} as const;

/** Shown only to the member who asked. `value` names the thread, never the browser session. */
export function browserOpenedMessage(value: string) {
  const text =
    "Carl opened a browser for this. Only you can watch it or take control, and only you see this.";
  const button = (label: string, action_id: string) => ({
    type: "button" as const,
    text: { type: "plain_text" as const, text: label },
    action_id,
    value,
  });
  const blocks: AnyMessageBlock[] = [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      elements: [
        button("Watch", BROWSER_ACTIONS.watch),
        button("Take control", BROWSER_ACTIONS.control),
      ],
    },
  ];
  return { text, blocks };
}

/** The one place a live link is shown: a modal, which only the member who clicked can see. */
export function liveBrowserModal(url: string, control: boolean): ModalView {
  const text = control
    ? "You have control. When you're done, close that tab and press *Hand back to Carl* in the thread."
    : "This shows what Carl's browser is doing. Use *Take control* in the thread to step in.";
  return {
    type: "modal",
    title: { type: "plain_text", text: "Carl's browser" },
    close: { type: "plain_text", text: "Close" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${text}\nThis link opens for one minute. Don't share it: it works for anyone who has it.`,
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open the browser" },
            action_id: BROWSER_ACTIONS.opened,
            style: "primary",
            url,
          },
        ],
      },
    ],
  };
}
