import type { PendingCall } from "@carl/core";
import { z } from "zod";

// Argument names from Google's published Sheets MCP tool schemas (read 2026-12-29):
// https://developers.google.com/workspace/sheets/api/reference/mcp/tools_list/update_values
// and its siblings append_values, update_formulas and insert_dimension, and the server's own
// tools/list for batch_clear_values. Each is strict, so a tool of the same name with any other
// argument keeps the plain argument list.
const grid = z.array(z.array(z.json())).min(1);
const target = { spreadsheetId: z.string(), range: z.string() };
const writes = {
  update_values: z
    .strictObject({ ...target, values: grid })
    .transform(({ values, ...rest }) => ({ ...rest, rows: values })),
  append_values: z
    .strictObject({ ...target, values: grid })
    .transform(({ values, ...rest }) => ({ ...rest, rows: values })),
  update_formulas: z
    .strictObject({ ...target, formulas: grid })
    .transform(({ formulas, ...rest }) => ({ ...rest, rows: formulas })),
};
const insert = z
  .strictObject({
    spreadsheetId: z.string(),
    sheetId: z.int(),
    dimension: z.enum(["ROWS", "COLUMNS"]),
    startIndex: z.int().nonnegative(),
    endIndex: z.int().positive(),
    inheritFromBefore: z.boolean().optional(),
  })
  .refine(({ startIndex, endIndex }) => endIndex > startIndex);

const clear = z.strictObject({ spreadsheetId: z.string(), ranges: z.array(z.string()).min(1) });

type Field = readonly [label: string, value: string | undefined];
/** The preview cuts a field at 1,500 characters, so cells are split into fields below that. */
const fieldText = 1_400;
const a1 = /^(?:(?:'(?:[^']|'')+'|[^'!:]+)!)?([A-Z]{1,3})([1-9]\d{0,6})(?::[A-Z]{0,3}\d*)?$/i;

function columnNumber(letters: string) {
  return Array.from(letters.toUpperCase()).reduce(
    (total, char) => total * 26 + char.charCodeAt(0) - 64,
    0,
  );
}

function columnLetters(number: number): string {
  const rest = Math.floor((number - 1) / 26);
  const letter = String.fromCharCode(65 + ((number - 1) % 26));
  return rest ? columnLetters(rest) + letter : letter;
}

/** Names each cell from the range's first one. Without one, by its place in the new values. */
function cellNamer(range: string, appended: boolean) {
  const start = appended ? null : a1.exec(range);
  const [, column, row] = start ?? [];
  return (y: number, x: number) =>
    column && row
      ? `${columnLetters(columnNumber(column) + x)}${String(Number(row) + y)}`
      : `${appended ? "New row" : "Row"} ${String(y + 1)}, column ${String(x + 1)}`;
}

// Text is quoted, so it can't pass for a number or for a note such as "cleared".
function cell(value: z.core.util.JSONType, appended: boolean) {
  if (value === null) return appended ? "empty" : "unchanged";
  if (value === "" && !appended) return "cleared";
  return JSON.stringify(value);
}

function chunked(lines: readonly string[]) {
  const chunks: string[] = [];
  for (const line of lines) {
    const last = chunks.at(-1);
    if (last !== undefined && last.length + line.length < fieldText) {
      chunks[chunks.length - 1] = `${last}\n${line}`;
    } else chunks.push(line);
  }
  return chunks;
}

function writePreview(tool: keyof typeof writes, args: PendingCall["args"]) {
  const parsed = writes[tool].safeParse(args);
  if (!parsed.success) return;
  const { spreadsheetId, range, rows } = parsed.data;
  const appended = tool === "append_values";
  const name = cellNamer(range, appended);
  const lines = rows.flatMap((row, y) =>
    row.map((value, x) => `${name(y, x)}: ${cell(value, appended)}`),
  );
  const label = tool === "update_formulas" ? "New formulas" : "New values";
  return {
    fields: [
      [appended ? "Add rows after the table at" : "Range", range],
      ...chunked(lines).map((chunk, index): Field => [
        index ? `${label} (continued)` : label,
        chunk,
      ]),
      ["Spreadsheet ID", spreadsheetId],
    ] satisfies Field[],
    extra: false,
  };
}

function insertPreview(args: PendingCall["args"]) {
  const parsed = insert.safeParse(args);
  if (!parsed.success) return;
  const { spreadsheetId, sheetId, dimension, startIndex, endIndex, inheritFromBefore } =
    parsed.data;
  const noun = dimension === "ROWS" ? "row" : "column";
  const position = (index: number) =>
    dimension === "ROWS" ? String(index + 1) : columnLetters(index + 1);
  const count = endIndex - startIndex;
  return {
    fields: [
      [
        "Insert",
        `${String(count)} ${noun}${count === 1 ? "" : "s"}, at ${noun} ${position(startIndex)}`,
      ],
      [
        "Formatting",
        inheritFromBefore === undefined
          ? undefined
          : `Copied from the ${noun} ${inheritFromBefore ? "before" : "after"}`,
      ],
      ["Sheet ID", String(sheetId)],
      ["Spreadsheet ID", spreadsheetId],
    ] satisfies Field[],
    extra: false,
  };
}

function clearPreview(args: PendingCall["args"]) {
  const parsed = clear.safeParse(args);
  if (!parsed.success) return;
  const { spreadsheetId, ranges } = parsed.data;
  // Each range is quoted on its own line, so one can't pass for two.
  const lines = ranges.map((range) => JSON.stringify(range));
  return {
    fields: [
      ...chunked(lines).map((chunk, index): Field => [
        index ? "Clear values in (continued)" : "Clear values in",
        chunk,
      ]),
      ["Spreadsheet ID", spreadsheetId],
    ] satisfies Field[],
    extra: false,
  };
}

export function sheetPreview({ tool, args }: PendingCall) {
  if (tool === "batch_clear_values") return clearPreview(args);
  if (tool === "insert_dimension") return insertPreview(args);
  if (tool === "update_values" || tool === "append_values" || tool === "update_formulas") {
    return writePreview(tool, args);
  }
}
