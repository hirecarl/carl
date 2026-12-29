"""Shared by Carl's Office helpers: the theme, text measurement and PDF conversion."""

import shutil
import subprocess
import tempfile
from io import BytesIO
from pathlib import Path

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

# Office files name Calibri. Carlito has the same metrics, so measuring and rendering match.
FONT = "Calibri"
NAVY = "27364A"
ACCENT = "2F6FED"
STRIPE = "F1F4F8"
MUTED = "6B7280"


def _register(name, paths):
    for path in paths:
        if Path(path).exists():
            pdfmetrics.registerFont(TTFont(name, path))
            return


_register(
    "CarlText",
    [
        "/usr/share/fonts/truetype/crosextra/Carlito-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ],
)
_register(
    "CarlText-Bold",
    [
        "/usr/share/fonts/truetype/crosextra/Carlito-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ],
)


def text_width(text, size, bold=False):
    """The width of one line in points."""
    return pdfmetrics.stringWidth(text, "CarlText-Bold" if bold else "CarlText", size)


def line_count(text, width, size, bold=False):
    """How many lines the text takes when wrapped to this width in points."""
    total = 0
    for paragraph in str(text).split("\n"):
        lines, used = 1, 0.0
        for word in paragraph.split(" "):
            length = text_width(word, size, bold)
            space = text_width(" ", size, bold) if used else 0
            if used + space + length <= width:
                used += space + length
                continue
            if used:
                lines += 1
            # A word wider than the line is broken across lines.
            extra = int(length // width)
            lines += extra
            used = length - extra * width
        total += lines
    return total


def table_rows(data):
    """Rows with the header first, from a DataFrame or a list of rows."""
    if hasattr(data, "itertuples"):
        # Keep row labels from groupby(), describe() and value_counts().
        if type(data.index).__name__ != "RangeIndex":
            data = data.reset_index()
        rows = [list(data.columns), *map(list, data.itertuples(index=False, name=None))]
    else:
        rows = [list(row) for row in data]
    if not rows or not rows[0]:
        raise ValueError("A table needs a header row.")
    if any(len(row) != len(rows[0]) for row in rows):
        raise ValueError("Every table row needs as many cells as the header.")
    return [["" if value is None else str(value) for value in row] for row in rows]


def column_widths(rows, width):
    """Share the width by how much text each column holds."""
    weights = [min(max(len(row[column]) for row in rows), 40) + 4 for column in range(len(rows[0]))]
    return [width * weight / sum(weights) for weight in weights]


def figure_png(figure):
    """A PNG stream from a matplotlib figure or an image path."""
    if not hasattr(figure, "savefig"):
        return BytesIO(Path(figure).read_bytes())
    image = BytesIO()
    figure.savefig(image, format="png", dpi=150, bbox_inches="tight")
    image.seek(0)
    return image


def to_pdf(source, target):
    """Render a .docx or .pptx file to PDF with LibreOffice."""
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / f"render{Path(source).suffix.lower()}"
        shutil.copyfile(source, copy)
        subprocess.run(
            [
                "soffice",
                f"-env:UserInstallation=file://{folder}/profile",
                "--headless",
                "--convert-to",
                "pdf",
                "--outdir",
                folder,
                str(copy),
            ],
            check=True,
            timeout=90,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        result = Path(folder) / "render.pdf"
        if not result.exists():
            raise RuntimeError(f"LibreOffice could not convert {Path(source).name}.")
        shutil.move(result, target)


def save_office(path, suffix, write):
    """Save with write(path), converting to PDF when the path asks for one."""
    path = Path(path)
    if path.suffix.lower() == suffix:
        write(path)
    elif path.suffix.lower() == ".pdf":
        with tempfile.TemporaryDirectory() as folder:
            office = Path(folder) / f"document{suffix}"
            write(office)
            to_pdf(office, path)
    else:
        raise ValueError(f"Save as {suffix} or .pdf.")
