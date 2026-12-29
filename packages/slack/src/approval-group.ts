import { ValidationError, approvedCalls, groupableEmail } from "@carl/core";
import type { EmailArguments, PendingCall } from "@carl/core";
import type { AnyMessageBlock } from "slack-web-api-client";
import { listText } from "./approval-preview.js";

// Slack allows 3,000 characters in a section and 10 blocks in a container.
const sectionText = 2_900;
const containerBlocks = 10;

// Characters that reorder or hide text are written out, so an email reads as it will be sent.
const deceptive = /[\x00-\x09\x0b-\x1f\x7f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

function visible(value: string) {
  return value.replace(
    deceptive,
    (char) => `[U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`,
  );
}

/** Plain text, so nothing in an email is read as formatting or a mention. */
function sections(value: string) {
  const chunks: string[] = [];
  let current = "";
  for (const char of visible(value)) {
    if (current.length + char.length > sectionText) {
      chunks.push(current);
      current = "";
    }
    current += char;
  }
  chunks.push(current);
  return chunks.map((text) => ({
    type: "section" as const,
    text: { type: "plain_text" as const, text, emoji: false },
  }));
}

function recipients({ to, cc, bcc }: EmailArguments) {
  return [
    ["To", to],
    ["Cc", cc],
    ["Bcc", bcc],
  ].flatMap(([label, value]) =>
    Array.isArray(value) && value.length ? [`${String(label)}: ${listText(value) ?? ""}`] : [],
  );
}

function emailText(email: EmailArguments) {
  const { subject, body, htmlBody } = email;
  return [
    ...recipients(email),
    `Subject: ${subject}`,
    ...(body === undefined ? [] : [`\nBody:\n${body}`]),
    ...(htmlBody === undefined ? [] : [`\nHTML body:\n${htmlBody}`]),
  ].join("\n");
}

/**
 * A grouped email approval (ADR 0049): every recipient on the card, and each email in full in its
 * own folded block.
 */
export function emailGroupBlocks(call: Extract<PendingCall, { kind: "mcp" }>): AnyMessageBlock[] {
  const emails = approvedCalls(call).map(({ args }) => {
    const email = groupableEmail({ ...call, args });
    if (!email) throw new ValidationError("These emails can't be shown for one approval.");
    return email;
  });
  const noun = call.tool === "create_draft" ? "drafts" : "emails";
  const list = emails.map(
    (email, index) => `${String(index + 1)}. ${recipients(email).join("  |  ")}`,
  );
  return [
    ...sections(
      [
        `${String(emails.length)} separate ${noun}`,
        `Subject: ${emails[0]?.subject ?? ""}`,
        ...list,
      ].join("\n"),
    ),
    ...emails.map((email, index): AnyMessageBlock => {
      const children = sections(emailText(email));
      if (children.length > containerBlocks) {
        throw new ValidationError("The arguments are too large to show for approval.");
      }
      return {
        type: "container",
        title: {
          type: "plain_text",
          text: `Email ${String(index + 1)} of ${String(emails.length)}`,
        },
        is_collapsible: true,
        default_collapsed: true,
        child_blocks: children,
      };
    }),
  ];
}
