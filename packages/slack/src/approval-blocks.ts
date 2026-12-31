import {
  ValidationError,
  approvalArgumentChunks,
  approvalWait,
  describePendingCall,
} from "@carl/core";
import type { MemberId, PendingCall } from "@carl/core";
import type { AnyMessageBlock, Button } from "slack-web-api-client";
import { readableArguments, readableName } from "./approval-details.js";
import { emailGroupBlocks } from "./approval-group.js";
import { approvalPreview } from "./approval-preview.js";
import { BROWSER_ACTIONS } from "./browser-blocks.js";
import { escapeSlack } from "./escape.js";

/** Approval buttons' action ids share this prefix, the interactivity route's key. */
export const APPROVAL_ACTIONS = {
  prefix: "approval:",
  approve: "approval:approve",
  reject: "approval:reject",
  always: "approval:always",
} as const;

/** What an approval message shows; `value` identifies the request in each button's payload. */
export interface ApprovalCard {
  readonly call: PendingCall;
  readonly requester: MemberId;
  readonly value: string;
  readonly offerAlwaysAllow?: boolean;
}

export type ApprovalDecision =
  | {
      readonly kind: "approved" | "rejected";
      readonly by: MemberId;
      readonly alwaysAllowed?: boolean;
    }
  | { readonly kind: "expired" };

// Tool names keep their underscores; characters that would end the bold text are dropped.
function escape(text: string) {
  return escapeSlack(text.replace(/[\x00-\x1f\x7f`*~]/g, " "));
}

function summary({ call, requester }: ApprovalCard) {
  const { tool, connection, description } = describePendingCall(call);
  const title =
    `*${escape(readableName(tool))}*` + (connection ? ` in *${escape(connection)}*` : "");
  return {
    tool,
    title,
    text: [title, ...(description ? [escape(description)] : []), `Requested by <@${requester}>`],
  };
}

function section(text: string): AnyMessageBlock {
  return { type: "section", text: { type: "mrkdwn", text } };
}

function context(text: string): AnyMessageBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

/**
 * What the call does in plain words, then the exact arguments folded below it. They start open when
 * the plain version had to leave something out.
 * source: https://docs.slack.dev/reference/block-kit/blocks/container-block
 */
function cardBlocks(card: ApprovalCard): AnyMessageBlock[] {
  if (card.call.kind === "mcp" && card.call.copies) {
    return [section(summary(card).text.join("\n")), ...emailGroupBlocks(card.call)];
  }
  const preview = approvalPreview(card.call);
  const chunks = approvalArgumentChunks(card.call.args, preview !== undefined);
  if (!chunks) throw new ValidationError("The arguments are too large to show for approval.");
  const { tool, text } = summary(card);
  const { blocks, complete } = preview ?? readableArguments(card.call.args);
  return [
    section(text.join("\n")),
    ...blocks,
    {
      type: "container",
      title: {
        type: "plain_text",
        text: preview ? "Show all arguments" : `Exact details (${tool})`,
      },
      is_collapsible: true,
      default_collapsed: complete,
      // JSON, split to stay under Slack's section text limit. A container takes up to 10 blocks.
      child_blocks: chunks.map((chunk) => ({
        type: "section",
        text: preview
          ? { type: "plain_text", text: chunk, emoji: false }
          : { type: "mrkdwn", text: "```\n" + chunk + "\n```" },
      })),
    },
  ];
}

const isTakeOver = ({ kind, tool }: PendingCall) =>
  kind === "browser" && tool === "take_over_browser";

/** Carl hands the browser to the member, and waits for "Hand back". */
function takeOverMessage(
  card: ApprovalCard,
  button: (text: string, id: string, style?: "primary" | "danger") => Button,
) {
  const { site, args } = { site: "", ...card.call };
  const reason = typeof args.reason === "string" ? args.reason : "";
  const title = `<@${card.requester}>, the browser on *${escape(site)}* needs you`;
  const blocks: AnyMessageBlock[] = [
    section([title, ...(reason ? [`> ${escape(reason)}`] : [])].join("\n")),
    context(
      `Open the browser, do that part, then hand it back. Carl can't see the page until you do. Submit any form you fill in: what you typed is cleared when you hand back. What Carl reads afterwards can appear in this conversation. This expires in ${approvalWait(card.call).text}.`,
    ),
    {
      type: "actions",
      elements: [
        button("Open the browser", BROWSER_ACTIONS.control, "primary"),
        button("Hand back to Carl", APPROVAL_ACTIONS.approve),
        button("Close the browser", APPROVAL_ACTIONS.reject, "danger"),
      ],
    },
  ];
  return { text: title, blocks };
}

/**
 * An approval request with Approve and Reject buttons. Each button carries the same value.
 * source: https://docs.slack.dev/reference/block-kit/block-elements/button-element
 */
export function approvalMessage(card: ApprovalCard) {
  if (new TextEncoder().encode(card.value).byteLength > 2_000)
    throw new ValidationError("The approval button value is too long.");
  const button = (text: string, action_id: string, style?: "primary" | "danger") => ({
    type: "button" as const,
    text: { type: "plain_text" as const, text },
    action_id,
    value: card.value,
    ...(style && { style }),
  });
  if (isTakeOver(card.call)) return takeOverMessage(card, button);
  const { text: wait } = approvalWait(card.call);
  const blocks: AnyMessageBlock[] = [
    ...cardBlocks(card),
    context(`Carl does exactly this if you approve. This request expires in ${wait}.`),
    {
      type: "actions",
      elements: [
        button("Approve", APPROVAL_ACTIONS.approve, "primary"),
        button("Reject", APPROVAL_ACTIONS.reject, "danger"),
        ...(card.offerAlwaysAllow
          ? [
              {
                type: "button" as const,
                text: { type: "plain_text" as const, text: "Always allow" },
                action_id: APPROVAL_ACTIONS.always,
                value: card.value,
                confirm: {
                  title: { type: "plain_text" as const, text: "Always allow this tool?" },
                  text: {
                    type: "plain_text" as const,
                    text: "Approve this call and let connection users skip approval for eligible calls, mainly in DMs and scheduled runs. Carl still asks after reading earlier channel messages or recalling a fact.",
                  },
                  confirm: { type: "plain_text" as const, text: "Always allow" },
                  deny: { type: "plain_text" as const, text: "Cancel" },
                },
              },
            ]
          : []),
      ],
    },
  ];
  return { text: `Carl needs your approval: ${summary(card).title}`, blocks };
}

/** The request after a decision: the same summary, no buttons, and who decided. */
export function decidedMessage(card: ApprovalCard, decision: ApprovalDecision) {
  if (isTakeOver(card.call)) {
    const text =
      decision.kind === "expired"
        ? "The browser is closed: nobody handed it back."
        : `${decision.kind === "approved" ? "Browser handed back" : "Browser closed"} by <@${decision.by}>.`;
    return { text, blocks: [section(text)] };
  }
  const outcome =
    decision.kind === "expired"
      ? "Expired: not run"
      : `${decision.kind === "approved" ? "Approved" : "Rejected"} by <@${decision.by}>`;
  const undo =
    decision.kind === "approved" && decision.alwaysAllowed && card.call.kind === "mcp"
      ? ` The tool is now always allowed on this connection. To undo it, use \`connection ${card.call.connectionId} ask ${escape(card.call.tool)}\`.`
      : "";
  const blocks: AnyMessageBlock[] = [...cardBlocks(card), context(outcome + undo)];
  return { text: `${summary(card).title}. ${outcome}.${undo}`, blocks };
}
