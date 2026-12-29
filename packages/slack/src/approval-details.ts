import type { PendingCall } from "@carl/core";
import type { AnyMessageBlock, AnyRichTextBlockElement } from "slack-web-api-client";

type Arguments = PendingCall["args"];
type JSONValue = Arguments[string];

const maxValue = 1_500;
const maxLines = 30;
/** For all values together, so the message stays well within what Slack accepts. */
const maxText = 6_000;
const properWords = new Map(
  ["API", "GitHub", "Google", "HTML", "ID", "IDs", "PR", "Slack", "URL", "URLs"].map((word) => [
    word.toLowerCase(),
    word,
  ]),
);

/** Plain words for a tool or argument name: `startTime` and `start_time` become "Start time". */
export function readableName(name: string) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[\s_-]+/g, " ")
    .trim()
    .toLowerCase()
    .split(" ")
    .map((word) => properWords.get(word) ?? word)
    .join(" ");
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 128) || name;
}

const isoDate =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::00(?:\.0+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** The date and time as written, never moved to another time zone. Undefined for other text. */
function readableDate(text: string) {
  const match = isoDate.exec(text);
  if (!match) return undefined;
  const [, , , , hour, , offset] = match;
  const wall = hour === undefined ? `${text}T00:00` : text.slice(0, 16);
  const date = new Date(`${wall}:00Z`);
  // An impossible date such as February 30 stays as written.
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 16) !== wall) return undefined;
  const format = (options: Intl.DateTimeFormatOptions) =>
    date.toLocaleString("en-US", { ...options, timeZone: "UTC" }).replaceAll(" ", " ");
  const dayText = format({ weekday: "long", month: "long", day: "numeric", year: "numeric" });
  if (hour === undefined) return dayText;
  const zone = offset ? ` (UTC${offset === "Z" ? "" : offset})` : "";
  return `${dayText}, ${format({ hour: "numeric", minute: "2-digit" })}${zone}`;
}

function scalar(value: JSONValue | undefined) {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value === "" ? "Empty" : (readableDate(value) ?? value);
}

/** A list item or field on one line. Undefined if its own text could pass for another item. */
function item(value: JSONValue | undefined) {
  if (typeof value === "string" && /[\n\r,;]/.test(value)) return undefined;
  return scalar(value);
}

function joined(values: readonly (string | undefined)[], separator: string) {
  return values.includes(undefined) ? undefined : values.join(separator);
}

function fields(value: JSONValue) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return item(value);
  const parts = Object.entries(value).map(([key, entry]) => {
    const text = item(entry);
    return text === undefined ? undefined : `${readableName(key)}: ${text}`;
  });
  return parts.length ? joined(parts, ", ") : "None";
}

function readable(value: JSONValue | undefined) {
  if (Array.isArray(value)) {
    if (!value.length) return "None";
    const nested = value.some((entry) => typeof entry === "object");
    return joined(value.map(fields), nested ? "; " : ", ");
  }
  return scalar(value) ?? (value === undefined ? undefined : fields(value));
}

// Characters that reorder or hide text could make a value read as something else.
const deceptive = /[\x00-\x09\x0b-\x1f\x7f​‎‏‪-‮⁠-⁩﻿]/g;

/** Text with every hidden or reordering character shown as a replacement mark. */
export function visibleText(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(deceptive, "\uFFFD");
}

/**
 * Every argument on its own line in plain words. Values are untrusted: they go in rich text, which
 * Slack shows literally, and text with line breaks is quoted so it can't pass for another argument.
 * `complete` is false if something was too long to show here.
 * source: https://docs.slack.dev/reference/block-kit/blocks/rich-text-block
 */
export function readableArguments(args: Arguments): {
  readonly blocks: AnyMessageBlock[];
  readonly complete: boolean;
} {
  // IDs say the least to a person, so they go last.
  const isId = (key: string) => / IDs?$|^IDs?$/.test(readableName(key));
  const entries = Object.entries(args).sort(([a], [b]) => Number(isId(a)) - Number(isId(b)));
  if (!entries.length) return { blocks: [], complete: true };
  let complete = entries.length <= maxLines;
  let left = maxText;
  const elements = entries.slice(0, maxLines).flatMap(([key, value]): AnyRichTextBlockElement[] => {
    const plain = readable(value);
    let text = visibleText(plain ?? JSON.stringify(value));
    const limit = Math.min(maxValue, left);
    left -= Math.min(text.length, limit);
    if (text.length > limit) {
      complete = false;
      const more = text.length - limit;
      text = `${text.slice(0, limit)}… (${String(more)} more characters in the exact details)`;
    }
    const label = {
      type: "text" as const,
      text: `${readableName(key).replace(deceptive, "�")}: `,
      style: { bold: true },
    };
    const shown = {
      type: "text" as const,
      text,
      ...(plain === undefined && { style: { code: true } }),
    };
    if (!text.includes("\n"))
      return [
        { type: "rich_text_section" as const, elements: [label, { ...shown, text: `${text}\n` }] },
      ];
    return [
      { type: "rich_text_section" as const, elements: [label] },
      { type: "rich_text_quote" as const, elements: [shown] },
    ];
  });
  if (entries.length > maxLines)
    elements.push({
      type: "rich_text_section",
      elements: [
        {
          type: "text",
          text: `${String(entries.length - maxLines)} more in the exact details.`,
          style: { bold: true },
        },
      ],
    });
  return { blocks: [{ type: "rich_text", elements }], complete };
}
