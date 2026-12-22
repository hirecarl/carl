export const summaryInstruction =
  "If your answer needs more than a few sentences, open with a one- or two-sentence summary that answers the request on its own, then leave a blank line before the detail. Keep short answers short and use no summary heading or label.";

/** Includes rules and all-bold titles. A bold line that ends like a sentence is prose. */
const heading =
  /^ {0,3}(?:#{1,6}(?:\s|$)|(\*\*|__)(?:(?!\1).)*[^.!?。！？]\1:?\s*$|(?:-{3,}|\*{3,}|_{3,})\s*$)/u;
const maxLength = 300;
/** An earlier sentence end is more likely an abbreviation, such as `vs.`, than a summary. */
const minSentence = 40;
const nonProse = /^(?: {4}|\t|\s*(?:```|~~~|\||>|[-+*]\s|\d+[.)]\s|(?:-{3,}|\*{3,}|_{3,})\s*$))/u;

export function replySummary(reply: string | undefined): string | undefined {
  const lines = (reply ?? "").trimEnd().split(/\r?\n/u);
  let start = 0;
  while (start < lines.length) {
    const line = lines[start] ?? "";
    if (line.trim() && !heading.test(line)) {
      if (!/^ {0,3}(?:=+|-+)\s*$/u.test(lines[start + 1] ?? "")) break;
      start++;
    }
    start++;
  }

  const paragraph: string[] = [];
  for (const line of lines.slice(start)) {
    if (!line.trim() || heading.test(line) || nonProse.test(line)) break;
    if (/^\s*[:|-]+(?:\s*\|\s*[:|-]+)+\s*$/u.test(line)) return;
    paragraph.push(line.trim());
  }
  const text = paragraph
    .join(" ")
    .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()]*\))+(?:\s+"[^"]*")?\)/gu, "$1")
    .replace(/<(https?:\/\/[^<>|\s]+)\|[^<>]*>/giu, "$1")
    // Markers inside a word stay, so `user_id and org_id` keeps its underscores.
    .replace(
      /(?<![\p{L}\p{N}])(\*\*\*|___|\*\*|__|~~|`+|\*|_)(\S(?:.*?\S)?)\1(?![\p{L}\p{N}])/gu,
      "$2",
    )
    .replace(/\s+/gu, " ")
    .trim();
  // A lead-in such as "Here are the results:" says nothing without the list after it.
  if (!text || /[:：]$/u.test(text)) return;
  if (text.length <= maxLength) return text;
  const prefix = text.slice(0, maxLength);
  const lastSentence = [...prefix.matchAll(/[.!?](?=\s)|[。！？]/gu)].at(-1);
  if (lastSentence && lastSentence.index >= minSentence)
    return prefix.slice(0, lastSentence.index + 1);
  const lastSpace = prefix.lastIndexOf(" ");
  if (lastSpace > 0) return `${prefix.slice(0, lastSpace)}…`;
}
