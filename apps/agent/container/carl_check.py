"""Render a document and look for empty pages, overflowing text and unfilled placeholders."""

import subprocess
import tempfile
from pathlib import Path

from docx import Document
from PIL import Image
from pptx import Presentation
from pptx.util import Emu

from carl_edit import PLACEHOLDER
from carl_office import line_count, to_pdf

# Points. Sizes a PowerPoint theme usually gives text that sets none itself.
BODY_SIZE, TITLE_SIZE = 18, 32
MAX_RENDERED_PAGES = 60


def _height(frame, width, default):
    width -= Emu(frame.margin_left + frame.margin_right).pt
    total = Emu(frame.margin_top + frame.margin_bottom).pt
    for paragraph in frame.paragraphs:
        sizes = [run.font.size for run in paragraph.runs if run.font.size]
        size = max(sizes) if sizes else paragraph.font.size
        size = size.pt if size else default
        indent = 27 * (paragraph.level + 1) if paragraph.level else 0
        total += line_count(paragraph.text, max(width - indent, size), size) * size * 1.2
    return total


def _slide_problems(path):
    presentation = Presentation(path)
    right, bottom = presentation.slide_width, presentation.slide_height
    for number, slide in enumerate(presentation.slides, start=1):
        content = False
        for shape in slide.shapes:
            # A placeholder without its own position inherits one from the layout.
            if None in (shape.left, shape.top, shape.width, shape.height):
                content = content or (shape.has_text_frame and bool(shape.text.strip()))
                continue
            name = f"Slide {number}: {shape.name}"
            if (
                shape.left < 0
                or shape.top < 0
                or shape.left + shape.width > right + Emu(12700)
                or shape.top + shape.height > bottom + Emu(12700)
            ):
                yield f"{name} reaches outside the slide."
            if shape.has_text_frame:
                text = shape.text_frame.text.strip()
                content = content or bool(text)
                title = shape.is_placeholder and shape.placeholder_format.idx == 0
                needed = _height(
                    shape.text_frame, Emu(shape.width).pt, TITLE_SIZE if title else BODY_SIZE
                )
                if text and needed > Emu(shape.height).pt * 1.05:
                    yield f"{name} has more text than fits ({text[:40]!r})."
            elif shape.has_table:
                content = True
                width = [Emu(column.width).pt for column in shape.table.columns]
                needed = sum(
                    max(
                        _height(cell.text_frame, width[index], BODY_SIZE)
                        for index, cell in enumerate(row.cells)
                    )
                    for row in shape.table.rows
                )
                if Emu(shape.top).pt + needed > Emu(bottom).pt:
                    yield f"Slide {number}: the table runs off the slide."
            else:
                content = True
        if not content:
            yield f"Slide {number} is empty."


def _text_of(path, suffix):
    if suffix == ".docx":
        document = Document(path)
        parts = [document.element.body, *(s.header._element for s in document.sections)]
        parts += [s.footer._element for s in document.sections]
        return "\n".join(
            "".join(node.text or "" for node in paragraph.iter("{*}t"))
            for part in parts
            for paragraph in part.iter("{*}p")
        )
    return subprocess.run(
        ["pdftotext", str(path), "-"], check=True, capture_output=True, text=True, timeout=60
    ).stdout


def _blank_pages(pdf, folder):
    subprocess.run(
        ["pdftoppm", "-r", "20", "-gray", "-png", "-l", str(MAX_RENDERED_PAGES), pdf, "page"],
        check=True,
        cwd=folder,
        capture_output=True,
        timeout=60,
    )
    pages = sorted(Path(folder).glob("page-*.png"))
    blank = []
    for number, page in enumerate(pages, start=1):
        with Image.open(page) as image:
            low, high = image.convert("L").getextrema()
        if high - low < 8:
            blank.append(number)
    return len(pages), blank


def check(path):
    """Print and return the problems in a .docx, .pptx or .pdf file. An empty list passes."""
    path = Path(path).resolve()
    suffix = path.suffix.lower()
    if suffix not in (".docx", ".pptx", ".pdf"):
        raise ValueError("check() reads .docx, .pptx and .pdf files.")
    problems = []
    with tempfile.TemporaryDirectory() as folder:
        pdf = path
        if suffix != ".pdf":
            pdf = Path(folder) / "render.pdf"
            to_pdf(path, pdf)
        pages, blank = _blank_pages(str(pdf), folder)
        problems += [f"Page {number} is blank." for number in blank]
        if suffix == ".pptx":
            problems += _slide_problems(path)
            text = _text_of(pdf, ".pdf")
        else:
            text = _text_of(path, suffix)
    left = sorted({match[1] for match in PLACEHOLDER.finditer(text)})
    if left:
        problems.append(f"Unfilled placeholders: {', '.join(left)}.")
    print(f"Checked {pages} rendered pages of {path.name}.")
    print("\n".join(problems) if problems else "No problems found.")
    return problems
