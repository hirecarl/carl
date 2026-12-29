# 0048: Make and edit Office files in the analysis sandbox

- Status: Proposed
- Date: 2026-12-29
- Deciders: Maintainers
- Builds on: [0031](0031-analysis-sandbox.md)

## Context
Members ask for Word documents and slide decks, not only charts and PDF reports, and hand Carl an existing file to update without losing its look. `run_python` attached XLSX, CSV and PDF, and left a model to write every layout detail itself.

## Decision
`run_python` also attaches `.docx` and `.pptx`. The image gains helpers so the model writes little code.

- **Libraries.** `python-docx`, `pypdf`, `lxml`, XlsxWriter and Poppler come from Debian bookworm, like the data libraries. `python-pptx` is not packaged there, so pip installs version 1.0.2 at build time with a hash check and no dependency resolution. Nothing is installed at run time.
- **Creating.** `carl_docx.Document` builds Word documents. `carl_deck.Deck` builds 16:9 decks with one theme. It measures text with metric-compatible fonts, continues long lists and tables on further slides, and refuses what cannot fit. Both save to `.pdf` through LibreOffice.
- **Editing.** `carl_edit` changes the XML of an existing package and copies every other part unchanged. Replaced text takes the formatting of the run where it starts. Cell edits keep styles, formulas and charts, drop cached formula results and ask Excel to recalculate. PDF form fields are listed and filled with `pypdf`. A file that a member uploaded can be edited the same way once it is in the sandbox.
- **Checking.** `carl_check.check` renders a document with LibreOffice and reports blank pages, unfilled placeholders, shapes outside a slide and text that is measured as too long for its box. It reads the results, not pictures of them: the model does not see the rendered pages.
- **Output checks.** An Office file is attached only if it is a zip holding the main part of its format.
- **Size.** Each attachment can be up to 4 MiB, the same as the total per reply, up from 1 MiB. Edited documents with pictures often pass 1 MiB.
- **Image size.** LibreOffice (Writer and Impress only) and Carlito are included. Measured on arm64, the image grows from 1.92 GB to 2.37 GB on disk and from 417 MB to 540 MB compressed.

## Consequences
- A pull request builds the image and runs the helper tests in it (`pnpm test:container`).
- Deploys and cold pulls of the image take longer.
- LibreOffice is not Microsoft Office. A document that passes the check can still wrap differently there.
- Text in charts, SmartArt and embedded objects is not edited. Spreadsheets are not rendered, so formula results are computed only when the file is opened.

## Alternatives considered
- Structural checks only: about 290 MB smaller, but no page count, no blank-page check and no PDF output from documents or decks.
- Editing with `openpyxl`, `python-docx` and `python-pptx` object models: less code, but saving through them can drop parts they do not understand.
- A hosted document conversion service: the file would leave the sandbox, which has no network.
