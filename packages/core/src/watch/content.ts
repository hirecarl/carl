import { Parser, parseFeed } from "htmlparser2";
import { z } from "zod";
import { scheduleWebhookBodyLimit } from "../agent/schedule-tools.js";
import { WatchError } from "./fetch.js";

const textLimit = 20_000;
const lineLimit = 5_000;
const excerptLimit = 3_000;
const entriesShown = 10;
const idsKept = 500;

const entry = z.object({
  title: z.string(),
  link: z.string(),
  summary: z.string(),
  date: z.string().optional(),
});
type FeedEntry = z.infer<typeof entry>;

/** What a watch keeps between checks: hashes and bounded excerpts, never a whole page. */
export const watchBaseline = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("page"), lines: z.array(z.string()), text: z.string() }),
  z.object({ kind: z.literal("feed"), seen: z.array(z.string()), recent: z.array(entry) }),
]);
export type WatchBaseline = z.infer<typeof watchBaseline>;

const skipped = new Set(["head", "script", "style", "noscript", "template", "svg", "iframe"]);
const blocks = new Set(
  "address article aside blockquote br dd div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody td th thead tr ul".split(
    " ",
  ),
);

function tidy(text: string) {
  return text
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * The text a reader sees, one block per line. Markup, scripts and hidden parts are dropped, so a
 * new ad tag or build timestamp is not a change. A page's `<main>` wins over its menus and footer.
 */
function readableLines(html: string) {
  let all = "";
  let main = "";
  let hidden = 0;
  let inMain = 0;
  const open: { hides: boolean; main: boolean }[] = [];
  const add = (text: string) => {
    if (hidden) return;
    all += text;
    if (inMain) main += text;
  };
  const parser = new Parser({
    onopentag(name, attributes) {
      const hides =
        skipped.has(name) || "hidden" in attributes || attributes["aria-hidden"] === "true";
      const isMain = name === "main" || attributes.role === "main";
      if (blocks.has(name)) add("\n");
      open.push({ hides, main: isMain });
      if (hides) hidden++;
      if (isMain) inMain++;
    },
    ontext: add,
    onclosetag(name) {
      const closed = open.pop();
      if (closed?.hides) hidden--;
      if (blocks.has(name)) add("\n");
      if (closed?.main) inMain--;
    },
  });
  parser.end(html);
  const focused = tidy(main);
  return focused.join("").length >= 200 ? focused : tidy(all);
}

/** FNV-1a: enough to tell whether a line was there before. */
function hash(text: string) {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value = Math.imul(value ^ text.charCodeAt(index), 0x01000193);
  }
  return (value >>> 0).toString(36);
}

const clip = (text: string | undefined, limit: number) =>
  (text ?? "").replace(/\s+/g, " ").trim().slice(0, limit);

function readFeed(body: string) {
  const feed = parseFeed(body);
  if (!feed) return;
  return feed.items.map(({ id, title, link, description, pubDate }) => {
    const date = pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString() : undefined;
    const item: FeedEntry = {
      title: clip(title, 200),
      link: clip(link, 500),
      // Feed descriptions are often HTML.
      summary: clip(readableLines(description ?? "").join(" "), 400),
      ...(date && { date }),
    };
    const fallback = item.link === "" ? `${item.title}\n${date ?? ""}` : item.link;
    return { id: hash(id ?? fallback), item };
  });
}

function looksLikeFeed(body: string, contentType: string) {
  return (
    !contentType.includes("html") &&
    (contentType.includes("xml") || /^\s*<(?:\?xml|rss\b|feed\b|rdf:RDF\b)/.test(body))
  );
}

function counts(values: readonly string[]) {
  const result = new Map<string, number>();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

/** The lines `from` has more of than `than`, by hash, so a reordered page is not a change. */
function extra(from: readonly string[], than: readonly string[], text: readonly string[]) {
  const left = counts(than);
  return text.filter((_, index) => {
    const key = from[index] ?? "";
    const spare = left.get(key) ?? 0;
    left.set(key, spare - 1);
    return spare <= 0;
  });
}

function excerpt(lines: readonly string[]) {
  return lines.join("\n").slice(0, excerptLimit);
}

/** The payload a run gets, within what a scheduled run's estimate covers. */
function payload(data: { url: string; entries?: FeedEntry[]; [key: string]: unknown }) {
  let result = JSON.stringify(data);
  while (result.length > scheduleWebhookBodyLimit / 2 && data.entries?.length) {
    data.entries = data.entries.slice(0, -1);
    result = JSON.stringify(data);
  }
  return result.slice(0, scheduleWebhookBodyLimit);
}

function comparePage(url: string, body: string, contentType: string, before?: WatchBaseline) {
  const lines = (contentType === "text/plain" ? tidy(body) : readableLines(body)).slice(
    0,
    lineLimit,
  );
  if (!lines.length) {
    throw new WatchError("It has no readable text. It may only show content with JavaScript.");
  }
  const baseline: WatchBaseline = {
    kind: "page",
    lines: lines.map(hash),
    text: lines.join("\n").slice(0, textLimit),
  };
  if (before?.kind !== "page") return { baseline };
  const old = before.text.split("\n");
  const added = extra(baseline.lines, before.lines, lines);
  const gone = extra(before.lines, baseline.lines, before.lines);
  if (!added.length && !gone.length) return { baseline };
  const removed = extra(old.map(hash), baseline.lines, old);
  return {
    baseline,
    change: payload({ url, before: excerpt(removed), after: excerpt(added) }),
  };
}

/**
 * Compares what an address holds now with the last check. The first check only stores a baseline.
 * `change` is set when a feed has new entries or a page's readable text differs.
 */
export function compareWatch(
  url: string,
  response: { body: string; contentType: string },
  before?: WatchBaseline,
): { baseline: WatchBaseline; change?: string } {
  const { body, contentType } = response;
  const items = looksLikeFeed(body, contentType) ? readFeed(body) : undefined;
  if (!items) {
    if (before?.kind === "feed" || (contentType.includes("xml") && !contentType.includes("html"))) {
      throw new WatchError("It isn't a readable RSS or Atom feed.");
    }
    return comparePage(url, body, contentType, before);
  }
  if (before?.kind === "page") throw new WatchError("It's now a feed instead of a web page.");
  const seen = new Set(before?.seen);
  const fresh = items.filter(({ id }) => !seen.has(id)).map(({ item }) => item);
  const baseline: WatchBaseline = {
    kind: "feed",
    seen: [...new Set([...items.map(({ id }) => id), ...seen])].slice(0, idsKept),
    recent: items.slice(0, entriesShown).map(({ item }) => item),
  };
  if (!before || !fresh.length) return { baseline };
  return {
    baseline,
    change: payload({ url, newEntries: fresh.length, entries: fresh.slice(0, entriesShown) }),
  };
}

/** What the last check saw, for a run a member starts by hand. */
export function watchSnapshot(url: string, baseline: WatchBaseline) {
  const note = "A member started this run by hand. Nothing has necessarily changed.";
  return baseline.kind === "feed"
    ? payload({ url, note, entries: baseline.recent })
    : payload({ url, note, text: baseline.text.slice(0, excerptLimit) });
}
