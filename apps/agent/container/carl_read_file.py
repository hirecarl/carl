"""Read a bounded section of an attachment inside the analysis sandbox."""

import json
import subprocess
import zipfile

MAX_ZIP_BYTES = 64 * 1024 * 1024
MAX_ZIP_ENTRIES = 2_000
MAX_PAGES = 100
MAX_ROWS = 5_000
MAX_ROWS_PER_READ = 500
MAX_COLUMNS = 100
# JSON-escaped bytes, matching inboundFileLimits.output: the result reaches the model escaped.
MAX_OUTPUT = 14_000


def escaped_size(text):
    return len(json.dumps(text, ensure_ascii=False).encode("utf-8", "replace"))


def fit(text, limit):
    part = text[:limit]
    while (size := escaped_size(part)) > MAX_OUTPUT:
        part = part[:len(part) * MAX_OUTPUT // (size + 1)]
    return part


def page_count():
    info = subprocess.run(["pdfinfo", "in/document"], check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL).stdout.decode("utf-8", "replace")
    return next(int(line.split()[1]) for line in info.splitlines() if line.startswith("Pages:"))


def read_pdf(page, offset, limit):
    total = page_count()
    if page > total:
        print(f"This PDF has {total} pages.")
        return
    last = min(total, page + MAX_PAGES - 1)
    result = subprocess.run(
        ["pdftotext", "-f", str(page), "-l", str(last), "in/document", "-"],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    # pdftotext ends each page with a form feed.
    pages = result.stdout.decode("utf-8", "replace").split("\f")[:-1]
    if not any(text.strip() for text in pages):
        print(f"No extractable text on pages {page}-{last} of {total}. The PDF may be a scan.")
        return
    text = "\n".join(f"[Page {page + index}]\n{body.strip()}" for index, body in enumerate(pages))
    part = fit(text[offset:], limit)
    end = offset + len(part)
    more = ""
    if end < len(text):
        more = f" Next offset: {end} with page {page}."
    elif last < total:
        more = f" Continue with page {last + 1}, offset 0."
    print(f"Pages {page}-{last} of {total}, characters {offset}-{end} of {len(text)}.{more}")
    print(part)


def read_xlsx(sheet, offset, limit):
    from openpyxl import load_workbook

    with zipfile.ZipFile("in/document") as archive:
        entries = archive.infolist()
        if len(entries) > MAX_ZIP_ENTRIES or sum(e.file_size for e in entries) > MAX_ZIP_BYTES:
            print("The workbook exceeds Carl's decompression limit.")
            return

    with open("in/document", "rb") as file:
        book = load_workbook(file, read_only=True, data_only=True, keep_links=False)
        try:
            names = fit(json.dumps(book.sheetnames, ensure_ascii=False), 1_000)
            if sheet is not None and sheet not in book.sheetnames:
                print(f"No sheet with that name. Sheets: {names}")
                return
            if offset >= MAX_ROWS:
                print(f"Carl can read the first {MAX_ROWS} rows of a worksheet.")
                return
            table = book[sheet] if sheet is not None else book.worksheets[0]
            # Some exporters write a wrong size, which would hide columns and rows.
            table.reset_dimensions()
            rows = table.iter_rows(
                min_row=offset + 1,
                # One extra row and column show whether there is more.
                max_row=min(MAX_ROWS, offset + min(limit, MAX_ROWS_PER_READ)) + 1,
                max_col=MAX_COLUMNS + 1,
                values_only=True,
            )
            lines = []
            remaining = MAX_OUTPUT - 2_500
            wanted = min(MAX_ROWS - offset, limit, MAX_ROWS_PER_READ)
            more = wide = False
            for row in rows:
                if len(lines) == wanted:
                    more = True
                    break
                wide = wide or len(row) > MAX_COLUMNS and row[MAX_COLUMNS] is not None
                cells = list(row[:MAX_COLUMNS])
                while cells and cells[-1] is None:
                    cells.pop()
                line = json.dumps(cells, default=str, ensure_ascii=False)
                size = escaped_size(line)
                if size > remaining:
                    more = True
                    if not lines:
                        lines.append(fit(line, 4_000) + " (row cut)")
                    break
                lines.append(line)
                remaining -= size
            print(f"Sheet {json.dumps(table.title, ensure_ascii=False)} of {names}.")
            end = offset + len(lines)
            if not lines:
                print(f"No rows after row {offset}.")
                return
            note = " Last row of the sheet."
            if more:
                note = (f" Next offset: {end}." if end < MAX_ROWS
                        else f" More rows follow; Carl reads the first {MAX_ROWS}.")
            if wide:
                note += f" Only the first {MAX_COLUMNS} columns are shown."
            print(f"Rows {offset + 1}-{end}.{note}")
            print("\n".join(lines))
        finally:
            book.close()


def read():
    with open("in/options.json", encoding="utf-8") as file:
        options = json.load(file)
    try:
        if options["pdf"]:
            read_pdf(options["page"], options["offset"], options["limit"])
        else:
            read_xlsx(options["sheet"], options["offset"], options["limit"])
    except Exception:
        print("Carl could not parse this file. It may be damaged or password-protected,"
              " or the page may not exist.")
