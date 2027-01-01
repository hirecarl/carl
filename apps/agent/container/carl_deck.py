"""Build 16:9 PowerPoint decks whose text is measured so it fits its slide."""

import re

import carl_brand
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE, PP_ALIGN
from pptx.util import Emu, Inches, Pt

from carl_office import (
    ACCENT,
    NAVY,
    STRIPE,
    column_widths,
    figure_png,
    line_count,
    save_office,
    table_rows,
)

# Points. A text box has 7.2 points of inner margin on each side.
INSET = 14.4
LEFT, TOP, WIDTH, HEIGHT = 43, 112, 874, 394
GAP = 30
COLUMN = (WIDTH - GAP) // 2
BODY_SIZES = (22, 20, 18, 16)
TABLE_SIZES = (16, 14, 12, 11)
INDENT = 27
CHARTS = {
    "bar": XL_CHART_TYPE.COLUMN_CLUSTERED,
    "hbar": XL_CHART_TYPE.BAR_CLUSTERED,
    "line": XL_CHART_TYPE.LINE_MARKERS,
    "pie": XL_CHART_TYPE.PIE,
}


def _theme_font(presentation, family):
    """Name the brand font in the theme, which all the deck's text follows."""
    latin = re.compile(rb'(<a:(?:major|minor)Font>\s*<a:latin typeface=")[^"]*(")')
    for part in presentation.part.package.iter_parts():
        if str(part.partname).startswith("/ppt/theme/"):
            part._blob = latin.sub(lambda m: m[1] + family.encode() + m[2], part.blob)


def _color(value):
    return RGBColor.from_string(value)


def _place(shape, left, top, width, height):
    shape.left, shape.top = Pt(left), Pt(top)
    shape.width, shape.height = Pt(width), Pt(height)


def _flatten(items, level=0):
    for item in items:
        if isinstance(item, (list, tuple)):
            yield from _flatten(item, min(level + 1, 3))
        else:
            yield str(item), level


def _bullet_height(text, level, width, size):
    lines = line_count(text, width - INSET - INDENT * (level + 1), size)
    return lines * size * 1.2 + size * 0.5


def _paginate(bullets, width, height, size):
    pages, page, used = [], [], 0.0
    for text, level in bullets:
        needed = _bullet_height(text, level, width, size)
        if needed > height - INSET:
            raise ValueError(f"A bullet is too long for one slide: {text[:60]!r}. Shorten it.")
        if page and used + needed > height - INSET:
            pages.append(page)
            page, used = [], 0.0
        page.append((text, level))
        used += needed
    if page:
        pages.append(page)
    return pages


def _fit_bullets(bullets, width, height):
    """The largest size that puts the bullets on one slide, else pages at the smallest."""
    for size in BODY_SIZES:
        pages = _paginate(bullets, width, height, size)
        if len(pages) <= 1:
            break
    return size, pages


def _write_bullets(shape, bullets, size):
    frame = shape.text_frame
    frame.word_wrap = True
    frame.auto_size = MSO_AUTO_SIZE.NONE
    for index, (text, level) in enumerate(bullets):
        paragraph = frame.paragraphs[0] if index == 0 else frame.add_paragraph()
        paragraph.text = text
        paragraph.level = level
        paragraph.font.size = Pt(size)
        paragraph.space_before = Pt(size * 0.4)


def _row_heights(rows, widths, size):
    return [
        max(line_count(value, width - INSET, size, index == 0) for value, width in zip(row, widths))
        * size
        * 1.2
        + 8
        for index, row in enumerate(rows)
    ]


def _paginate_table(rows, width, height):
    if len(rows[0]) > 10:
        raise ValueError("A slide table can have up to 10 columns. Split it or use a spreadsheet.")
    widths = column_widths(rows, width)
    for size in TABLE_SIZES:
        heights = _row_heights(rows, widths, size)
        if sum(heights) <= height:
            return size, widths, [(rows, heights)]
    pages, page, used = [], [], heights[0]
    for row, needed in zip(rows[1:], heights[1:]):
        if heights[0] + needed > height:
            raise ValueError("A table row is too tall for one slide. Shorten its text.")
        if used + needed > height:
            pages.append(page)
            page, used = [], heights[0]
        page.append((row, needed))
        used += needed
    pages.append(page)
    return (
        size,
        widths,
        [
            ([rows[0], *(row for row, _ in part)], [heights[0], *(high for _, high in part)])
            for part in pages
        ],
    )


class Deck:
    def __init__(self, title, subtitle=None):
        self.presentation = Presentation()
        self.presentation.slide_width, self.presentation.slide_height = Inches(40 / 3), Inches(7.5)
        self.presentation.core_properties.title = title[:255]
        self._cover(0, title, subtitle)
        logo = carl_brand.logo()
        if logo:
            self._picture(self.presentation.slides[0], str(logo), LEFT, 440, 200, 60)

    def _cover(self, layout, title, subtitle):
        slide = self.presentation.slides.add_slide(self.presentation.slide_layouts[layout])
        background = slide.background.fill
        background.solid()
        background.fore_color.rgb = _color(carl_brand.fill(NAVY))
        ink = carl_brand.on(carl_brand.fill(NAVY))
        self._title(slide, title, 70, 150, 820, 150, (44, 36, 28), ink, MSO_ANCHOR.BOTTOM)
        body = slide.placeholders[1]
        if not subtitle:
            body.element.getparent().remove(body.element)
            return
        _place(body, 70, 320, 820, 110)
        body.text_frame.word_wrap = True
        body.text = str(subtitle)
        paragraph = body.text_frame.paragraphs[0]
        paragraph.font.size = Pt(22)
        paragraph.font.color.rgb = _color(carl_brand.on(carl_brand.fill(NAVY), "D5DDEA"))
        paragraph.alignment = slide.shapes.title.text_frame.paragraphs[0].alignment
        if line_count(subtitle, 820 - INSET, 22) * 22 * 1.2 > 110 - INSET:
            raise ValueError("The subtitle is too long. Shorten it.")

    def _title(self, slide, text, left, top, width, height, sizes, color, anchor):
        shape = slide.shapes.title
        _place(shape, left, top, width, height)
        frame = shape.text_frame
        frame.word_wrap = True
        frame.auto_size = MSO_AUTO_SIZE.NONE
        frame.vertical_anchor = anchor
        for size in sizes:
            if line_count(text, width - INSET, size, True) * size * 1.2 <= height - INSET:
                break
        else:
            raise ValueError(f"A slide title is too long: {text[:60]!r}. Shorten it.")
        shape.text = str(text)
        for paragraph in frame.paragraphs:
            paragraph.font.size = Pt(size)
            paragraph.font.bold = True
            paragraph.font.color.rgb = _color(color)
            paragraph.alignment = PP_ALIGN.LEFT

    def _slide(self, title, layout):
        slide = self.presentation.slides.add_slide(self.presentation.slide_layouts[layout])
        ink = carl_brand.ink(NAVY)
        self._title(slide, title, LEFT, 24, WIDTH, 70, (30, 26, 22), ink, MSO_ANCHOR.BOTTOM)
        bar = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Pt(LEFT + 7), Pt(98), Pt(56), Pt(4))
        bar.fill.solid()
        bar.fill.fore_color.rgb = _color(carl_brand.accent(ACCENT))
        bar.line.fill.background()
        return slide

    def section(self, title, subtitle=None):
        self._cover(2, title, subtitle)

    def bullets(self, title, items):
        """A bulleted slide. A nested list indents; long lists continue on more slides."""
        size, pages = _fit_bullets(list(_flatten(items)), WIDTH, HEIGHT)
        for index, page in enumerate(pages):
            slide = self._slide(title if index == 0 else f"{title} (cont.)", 1)
            body = slide.placeholders[1]
            _place(body, LEFT, TOP, WIDTH, HEIGHT)
            _write_bullets(body, page, size)

    def table(self, title, data):
        """A table from a DataFrame or rows with a header first; long tables continue."""
        size, widths, pages = _paginate_table(table_rows(data), WIDTH, HEIGHT)
        for index, (rows, heights) in enumerate(pages):
            slide = self._slide(title if index == 0 else f"{title} (cont.)", 5)
            self._table(slide, rows, heights, widths, size, LEFT)

    def _table(self, slide, rows, heights, widths, size, left):
        table = slide.shapes.add_table(
            len(rows), len(rows[0]), Pt(left), Pt(TOP), Pt(sum(widths)), Pt(sum(heights))
        ).table
        for column, width in zip(table.columns, widths):
            column.width = Pt(width)
        for index, (row, values) in enumerate(zip(table.rows, rows)):
            row.height = Pt(heights[index])
            for cell, value in zip(row.cells, values):
                cell.text = value
                cell.fill.solid()
                head = carl_brand.fill(NAVY)
                cell.fill.fore_color.rgb = _color(
                    head if index == 0 else STRIPE if index % 2 == 0 else "FFFFFF"
                )
                cell.margin_top = cell.margin_bottom = Emu(Pt(3))
                for paragraph in cell.text_frame.paragraphs:
                    paragraph.font.size = Pt(size)
                    paragraph.font.bold = index == 0
                    paragraph.font.color.rgb = _color(
                        carl_brand.on(head) if index == 0 else "111827"
                    )

    def chart(self, title, categories, series, kind="bar"):
        """An editable native chart. series maps each name to one value per category."""
        if kind not in CHARTS:
            raise ValueError(f"Chart kind is one of {', '.join(CHARTS)}.")
        categories = [str(category) for category in categories]
        data = CategoryChartData()
        data.categories = categories
        for name, values in series.items():
            values = [None if value is None or value != value else float(value) for value in values]
            if len(values) != len(categories):
                raise ValueError(f"Series {name!r} needs one value per category.")
            data.add_series(str(name), values)
        if not categories or not series:
            raise ValueError("A chart needs categories and at least one series.")
        slide = self._slide(title, 5)
        chart = slide.shapes.add_chart(
            CHARTS[kind], Pt(LEFT), Pt(TOP), Pt(WIDTH), Pt(HEIGHT), data
        ).chart
        chart.font.size = Pt(14)
        chart.has_title = False
        chart.has_legend = kind == "pie" or len(series) > 1
        if chart.has_legend:
            chart.legend.position = XL_LEGEND_POSITION.BOTTOM
            chart.legend.include_in_layout = False
        brand = carl_brand.colors()
        if brand:
            # A pie colours each slice; other charts colour each series.
            parts = chart.plots[0].series
            if kind == "pie":
                parts = [parts[0].points[index] for index in range(len(categories))]
            for index, part in enumerate(parts):
                color = _color(brand[index % len(brand)])
                if kind == "line":
                    part.format.line.color.rgb = color
                else:
                    part.format.fill.solid()
                    part.format.fill.fore_color.rgb = color

    def _picture(self, slide, figure, left, top, width, height):
        picture = slide.shapes.add_picture(figure_png(figure), Pt(left), Pt(top))
        scale = min(Pt(width) / picture.width, Pt(height) / picture.height)
        picture.width, picture.height = int(picture.width * scale), int(picture.height * scale)
        picture.left = int(Pt(left) + (Pt(width) - picture.width) / 2)

    def image(self, title, figure, caption=None):
        """A matplotlib figure or an image file, fitted to the slide."""
        slide = self._slide(title, 5)
        self._picture(slide, figure, LEFT, TOP, WIDTH, HEIGHT - (40 if caption else 0))
        if caption:
            box = slide.shapes.add_textbox(Pt(LEFT), Pt(TOP + HEIGHT - 32), Pt(WIDTH), Pt(32))
            box.text_frame.word_wrap = True
            box.text_frame.text = str(caption)
            box.text_frame.paragraphs[0].font.size = Pt(14)
            if line_count(caption, WIDTH - INSET, 14) > 1:
                raise ValueError("Captions fit on one line. Shorten it.")

    def two_columns(self, title, left, right):
        """Each side is a list of bullets, a table, a matplotlib figure or an image path."""
        slide = self._slide(title, 3)
        for index, content in enumerate((left, right)):
            x = LEFT + index * (COLUMN + GAP)
            body = slide.placeholders[index + 1]
            # A list that starts with a row is a table; any other list is bullets.
            first = content[0] if isinstance(content, list) and content else ""
            if isinstance(content, list) and not isinstance(first, (list, tuple)):
                size, pages = _fit_bullets(list(_flatten(content)), COLUMN, HEIGHT)
                if len(pages) > 1:
                    raise ValueError("A column is too long. Shorten it or use two slides.")
                _place(body, x, TOP, COLUMN, HEIGHT)
                _write_bullets(body, pages[0] if pages else [], size)
                continue
            body.element.getparent().remove(body.element)
            if isinstance(content, str) or hasattr(content, "savefig"):
                self._picture(slide, content, x, TOP, COLUMN, HEIGHT)
                continue
            size, widths, pages = _paginate_table(table_rows(content), COLUMN, HEIGHT)
            if len(pages) > 1:
                raise ValueError("A column's table is too long. Give it its own slide.")
            self._table(slide, pages[0][0], pages[0][1], widths, size, x)

    def save(self, path):
        """Save as .pptx, or as a .pdf deck."""
        family = carl_brand.font(None)
        if family:
            _theme_font(self.presentation, family)
        save_office(path, ".pptx", lambda target: self.presentation.save(str(target)))
