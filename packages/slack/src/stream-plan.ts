const maxMarkdown = 12_000;
const tail = maxMarkdown * 0.75;
const maxStreamMs = 10 * 60 * 1_000;

interface Continuation {
  prefix: string;
  marker?: string;
}

interface Cut {
  end: number;
  suffix: string;
  continuation: Continuation | undefined;
}

type Boundary = "blank" | "line" | "table" | "fence" | "space";

function readLine(text: string, start: number) {
  const newline = text.indexOf("\n", start);
  const end = newline === -1 ? text.length : newline + 1;
  return { end, complete: newline !== -1, body: text.slice(start, end).replace(/\r?\n?$/, "") };
}

function openingFence(line: string): Continuation | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return;
  const marker = match[1];
  if (!marker || (marker.startsWith("`") && match[2]?.includes("`"))) return;
  if (2 * marker.length + 4 > maxMarkdown) return;
  const opener = line.length + marker.length + 4 > maxMarkdown ? marker : line;
  return { marker, prefix: opener + "\n" };
}

function closingFence(line: string, marker: string) {
  if (!line.startsWith(marker)) return false;
  const extra = line.slice(marker.length).trimEnd();
  return marker.startsWith("`") ? /^`*$/.test(extra) : /^~*$/.test(extra);
}

function tableCells(line: string) {
  return line
    .replace(/\\./g, "x")
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|");
}

function hasPipe(line: string) {
  return line.replace(/\\./g, "x").includes("|");
}

function tableDelimiter(header: string, line: string) {
  const cells = tableCells(line);
  return (
    cells.length === tableCells(header).length &&
    cells.every((cell) => /^:?-+:?$/.test(cell.trim()))
  );
}

function cutAt(text: string, end: number, continuation?: Continuation): Cut {
  const { marker } = continuation ?? {};
  const suffix = marker ? (text[end - 1] === "\n" ? marker : "\n" + marker) : "";
  return { end, suffix, continuation };
}

function wholeCharacter(text: string, end: number) {
  const unit = text.charCodeAt(end - 1);
  return (unit >= 0xd800 && unit <= 0xdbff) || (text[end - 1] === "\r" && text[end] === "\n")
    ? end - 1
    : end;
}

function cutInsideLine(text: string, offset: number, end: number, start: number) {
  // A run of markers in the middle of a line can become a fence at the start of a message.
  if (end <= offset || !/^ {0,3}(?:`{3}|~{3})/.test(text.slice(end, end + 6))) return end;
  const floor = Math.max(offset, start);
  const previous = text.slice(floor, end).search(/[^ `~][ `~]*$/u);
  return previous > 0 ? floor + previous : end;
}

interface WriteOptions {
  written?: string;
  continuation?: Continuation | undefined;
  mode?: "append" | "finish" | "expire";
}

export function takeMarkdown(
  markdown: string,
  { written = "", continuation, mode = "finish" }: WriteOptions = {},
) {
  const continuingTable = !written && continuation && !continuation.marker;
  const firstLine = continuingTable ? readLine(markdown, 0) : undefined;
  const tableRow = firstLine && hasPipe(firstLine.body);
  if (
    firstLine &&
    !tableRow &&
    !firstLine.complete &&
    mode === "append" &&
    markdown.length < maxMarkdown
  ) {
    return { part: written, rest: markdown, continuation, split: false };
  }
  const prefix =
    written || (continuation && (!continuingTable || tableRow) ? continuation.prefix : "");
  const text = prefix + markdown;
  const limit = mode === "expire" ? written.length : maxMarkdown;
  const start = prefix.length;
  if (mode === "finish" && text.length <= limit) {
    return { part: text, rest: "", continuation: undefined, split: false };
  }

  let format: Continuation | undefined;
  let hard = cutAt(text, start);
  let hold: number | undefined;
  const boundaries: Partial<Record<Boundary, Cut>> = {};
  for (let offset = 0; offset < text.length && offset <= limit;) {
    const line = readLine(text, offset);
    const marker = format?.marker;
    if (format && !marker && !hasPipe(line.body) && (line.complete || mode === "finish")) {
      format = undefined;
    }
    const before = format;
    let end = line.end;
    let kind: Boundary = "line";

    if (marker) {
      if (closingFence(line.body.replace(/^ {0,3}/, ""), marker)) format = undefined;
      kind = format ? "fence" : "line";
    } else if (format) {
      kind = "table";
    } else {
      format = openingFence(line.body);
      if (format) kind = "fence";
      else if (!line.body.trim()) kind = "blank";
      else {
        const delimiter = readLine(text, end);
        const pipe = hasPipe(line.body) || hasPipe(delimiter.body);
        if (
          pipe &&
          (delimiter.complete || mode !== "append") &&
          tableDelimiter(line.body, delimiter.body)
        ) {
          end = delimiter.end;
          const header = text.slice(offset, end);
          const tablePrefix = header.endsWith("\n") ? header : header + "\n";
          format = { prefix: tablePrefix.length <= maxMarkdown - 2 ? tablePrefix : "" };
          kind = "table";
        } else if (
          pipe &&
          mode === "append" &&
          !delimiter.complete &&
          /^[\s|:\-]*$/.test(delimiter.body)
        ) {
          hold ??= offset;
        }
      }
    }

    if (mode === "append" && !line.complete) {
      // An unfinished marker may still turn into a fence when the next delta arrives.
      const possibleFence = marker
        ? /^ {0,3}[`~]*[ \t]*$/.test(line.body)
        : /^ {0,3}(?:`{0,2}|~{0,2}|`{3,}[^`]*|~{3,}.*)$/.test(line.body);
      if (possibleFence || (!marker && offset >= tail)) hold ??= offset;
    }

    if (mode === "expire" && end > start) {
      if (offset < start) hard = cutAt(text, start, before);
      break;
    }
    const boundary = cutAt(text, end, format);
    // Text already sent always counts; appends left room for the closing fence.
    if (mode === "expire" || end + boundary.suffix.length <= limit) {
      if (end >= start) hard = boundary;
      if (
        (end > start || (end === start && written.length > 0)) &&
        end >= tail &&
        text[end - 1] === "\n"
      ) {
        boundaries[kind] = boundary;
      }
      if (end === text.length) break;
    } else {
      const syntax =
        (before === undefined && format !== undefined) ||
        (marker !== undefined && format === undefined);
      const keepLine = syntax || (hold === offset && offset >= tail);
      if (offset >= start && (offset > start || written.length > 0) && keepLine) break;
      const room = limit - (before?.marker ? before.marker.length + 1 : 0);
      const last = cutInsideLine(
        text,
        offset,
        wholeCharacter(text, Math.min(end - 1, room)),
        start,
      );
      if (last >= start && last >= offset) {
        hard = cutAt(text, last, before);
        const space = cutInsideLine(text, offset, text.lastIndexOf(" ", last - 1) + 1, start);
        if (space > start && space >= Math.max(tail, offset)) {
          boundaries.space = cutAt(text, space, before);
        }
      }
      break;
    }
    offset = end;
  }

  if (mode === "append" && hard.end === text.length) {
    const end = Math.max(start, wholeCharacter(text, hold ?? hard.end));
    return {
      part: end > start ? text.slice(0, end) : written,
      rest: text.slice(end),
      continuation,
      split: false,
    };
  }

  // An expired stream can only close the text Slack has already accepted.
  if (mode === "expire") {
    const onLine = hard.end === start ? hard.continuation : undefined;
    const cut = cutAt(text, start, onLine);
    return { part: written + cut.suffix, rest: markdown, continuation: onLine, split: true };
  }

  const { blank, line, table, fence, space } = boundaries;
  const cut = blank ?? line ?? table ?? fence ?? space ?? hard;
  const end = Math.max(start, cut.end);
  return {
    part: text.slice(0, end) + cut.suffix,
    rest: text.slice(end),
    continuation: cut.continuation,
    split: true,
  };
}

export function planStreamWrite(
  startedAt: number,
  now: number,
  written: string,
  markdown: string,
  final: boolean,
) {
  const expired = now - startedAt >= maxStreamMs;
  return takeMarkdown(markdown, {
    written,
    mode: expired ? "expire" : final ? "finish" : "append",
  });
}

export function* markdownParts(markdown: string) {
  let continuation: Continuation | undefined;
  while (markdown) {
    const next = takeMarkdown(markdown, { continuation });
    yield next.part;
    markdown = next.rest;
    continuation = next.continuation;
  }
}
