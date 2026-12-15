"""Build PDF reports with headings, text, tables and matplotlib figures."""

from io import BytesIO
from pathlib import Path
from xml.sax.saxutils import escape

from pandas import DataFrame, RangeIndex
from reportlab.lib.colors import HexColor, white
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Image, LongTable, Paragraph, SimpleDocTemplate, TableStyle

FONT_DIR = Path("/usr/share/fonts/truetype/dejavu")
MARGIN = 48
# SimpleDocTemplate's frames add 6 points of padding on each side.
CONTENT_WIDTH = A4[0] - 2 * (MARGIN + 6)

for font in ("DejaVuSans", "DejaVuSans-Bold"):
    pdfmetrics.registerFont(TTFont(font, str(FONT_DIR / f"{font}.ttf")))

STYLES = getSampleStyleSheet()
STYLES["Title"].fontName = STYLES["Heading2"].fontName = "DejaVuSans-Bold"
STYLES["BodyText"].fontName = "DejaVuSans"
CELL = ParagraphStyle("Cell", fontName="DejaVuSans", fontSize=9, leading=12)
HEADER = ParagraphStyle("Header", parent=CELL, fontName="DejaVuSans-Bold", textColor=white)


def _paragraph(text, style):
    return Paragraph(escape(str(text)).replace("\n", "<br/>"), style)


class Report:
    def __init__(self, title):
        self.title = title
        self.story = [_paragraph(title, STYLES["Title"])]

    def heading(self, text):
        self.story.append(_paragraph(text, STYLES["Heading2"]))

    def paragraph(self, text):
        self.story.append(_paragraph(text, STYLES["BodyText"]))

    def table(self, data):
        """Add a DataFrame or rows with a header as the first row."""
        if isinstance(data, DataFrame):
            # Keep row labels from groupby(), describe() and value_counts().
            if not isinstance(data.index, RangeIndex):
                data = data.reset_index()
            rows = [data.columns, *data.itertuples(index=False, name=None)]
        else:
            rows = list(data)
        if not rows or not len(rows[0]):
            return
        cells = [
            [_paragraph(value, HEADER if index == 0 else CELL) for value in row]
            for index, row in enumerate(rows)
        ]
        table = LongTable(
            cells,
            colWidths=CONTENT_WIDTH / len(rows[0]),
            repeatRows=1,
            splitInRow=1,
            spaceAfter=12,
            style=TableStyle(
                [
                    ("BACKGROUND", (0, 0), (-1, 0), HexColor("#27364a")),
                    ("ROWBACKGROUNDS", (0, 1), (-1, -1), [white, HexColor("#f1f4f8")]),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ]
            ),
        )
        self.story.append(table)

    def figure(self, fig):
        image = BytesIO()
        fig.savefig(image, format="png", dpi=120, bbox_inches="tight")
        image.seek(0)
        chart = Image(image, width=CONTENT_WIDTH, height=420, kind="proportional")
        chart.spaceAfter = 12
        self.story.append(chart)

    def save(self, path):
        document = SimpleDocTemplate(
            str(path),
            title=self.title,
            pagesize=A4,
            leftMargin=MARGIN,
            rightMargin=MARGIN,
            topMargin=MARGIN,
            bottomMargin=MARGIN,
        )
        document.build(self.story.copy())
