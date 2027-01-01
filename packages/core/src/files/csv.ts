import { ValidationError } from "../errors.js";

export type CsvCell = string | number | boolean | null;

export const csvLimits = { columns: 50, rows: 1_000, bytes: 1024 * 1024, cell: 10_000 };
const encoder = new TextEncoder();
// Excel uses the UTF-8 BOM to recognize the encoding when opening a CSV.
const bom = encoder.encode("\uFEFF");

function formatCell(cell: CsvCell): string {
  if (typeof cell !== "string") return cell === null ? "" : String(cell);
  if (cell.length > csvLimits.cell)
    throw new ValidationError("CSV cells can have up to 10,000 characters.");
  // source: https://owasp.org/www-community/attacks/CSV_Injection
  const text = /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** One line of a CSV, with text that a spreadsheet would run as a formula made harmless. */
export function csvLine(cells: readonly CsvCell[]): string {
  return `${cells.map(formatCell).join(",")}\r\n`;
}

export function buildCsv(
  columns: readonly string[],
  rows: readonly (readonly CsvCell[])[],
): Uint8Array {
  if (columns.length < 1 || columns.length > csvLimits.columns) {
    throw new ValidationError("CSV files need 1 to 50 columns.");
  }
  if (rows.length > csvLimits.rows)
    throw new ValidationError("CSV files can have up to 1,000 rows.");

  const chunks = [bom];
  let size = bom.byteLength;
  for (const row of [columns, ...rows]) {
    if (row.length !== columns.length)
      throw new ValidationError("Every CSV row must match the column count.");
    const bytes = encoder.encode(csvLine(row));
    size += bytes.byteLength;
    if (size > csvLimits.bytes) throw new ValidationError("CSV files can be up to 1 MiB.");
    chunks.push(bytes);
  }

  const csv = new Uint8Array(size);
  let offset = 0;
  for (const bytes of chunks) {
    csv.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return csv;
}

export function safeFilename(name: string): string {
  const csvSuffix = /(?:\.csv[. ]*)+$/i;
  const stem = name
    .replaceAll(/[\\/\p{Cc}]/gu, "")
    .replaceAll(/[^A-Za-z0-9 ._-]/gu, "-")
    .replaceAll(/-+/g, "-")
    .replace(csvSuffix, "")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 76)
    .replace(csvSuffix, "")
    .replace(/[. ]+$/, "");
  return `${stem || "table"}.csv`;
}

/**
 * A filename safe to show and upload: ASCII letters, digits, spaces, dots, dashes and
 * underscores, at most 80 characters, keeping a short extension. Empty names become `fallback`.
 */
export function safeName(name: string, fallback: string): string {
  const cleaned = name
    .replaceAll(/[\\/\p{Cc}]/gu, "")
    .replaceAll(/[^A-Za-z0-9 ._-]/gu, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^[. ]+|[. ]+$/g, "");
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 && cleaned.length - dot <= 6 ? cleaned.slice(dot) : "";
  const stem = cleaned
    .slice(0, cleaned.length - extension.length)
    .slice(0, 80 - extension.length)
    .replace(/[. ]+$/, "");
  return stem ? `${stem}${extension}` : fallback;
}
