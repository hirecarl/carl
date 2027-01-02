"""Build Word documents with headings, text, lists, tables, images, header and footer."""

import carl_brand
from docx import Document as new_document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Emu, Inches, Mm, Pt, RGBColor

from carl_office import (
    FONT,
    MUTED,
    NAVY,
    STRIPE,
    column_widths,
    figure_png,
    save_office,
    table_rows,
)

PAGES = {"a4": (Mm(210), Mm(297)), "letter": (Inches(8.5), Inches(11))}


def _shade(cell, color):
    shading = OxmlElement("w:shd")
    shading.set(qn("w:val"), "clear")
    shading.set(qn("w:fill"), color)
    cell._tc.get_or_add_tcPr().append(shading)


def _page_number(paragraph):
    field = OxmlElement("w:fldSimple")
    field.set(qn("w:instr"), "PAGE")
    paragraph._p.append(field)


class Document:
    def __init__(self, title, header=None, footer=None, size="a4"):
        self.document = new_document()
        section = self.document.sections[0]
        section.page_width, section.page_height = PAGES[size]
        for side in ("left_margin", "right_margin", "top_margin", "bottom_margin"):
            setattr(section, side, Inches(1))
        self.width = Emu(section.page_width - 2 * Inches(1))
        self.height = Emu(section.page_height - 2 * Inches(1))
        styles = self.document.styles
        family, ink = carl_brand.font(FONT), carl_brand.ink(NAVY)
        styles["Normal"].font.name = family
        styles["Normal"].font.size = Pt(11)
        for name in ("Title", "Heading 1", "Heading 2", "Heading 3"):
            styles[name].font.name = family
            styles[name].font.color.rgb = RGBColor.from_string(ink)
            fonts = styles[name].element.rPr.rFonts
            # Theme fonts would win over the name set above.
            for key in ("w:asciiTheme", "w:hAnsiTheme", "w:eastAsiaTheme", "w:cstheme"):
                fonts.attrib.pop(qn(key), None)
        self.document.core_properties.title = title[:255]
        self.document.add_heading(title, level=0)
        if header:
            paragraph = section.header.paragraphs[0]
            paragraph.text = header
            paragraph.runs[0].font.color.rgb = RGBColor.from_string(MUTED)
        logo = carl_brand.logo()
        if logo:
            picture = section.header.paragraphs[0].add_run().add_picture(str(logo))
            scale = min(Inches(2) / picture.width, Inches(0.4) / picture.height)
            picture.width, picture.height = int(picture.width * scale), int(picture.height * scale)
        bottom = section.footer.paragraphs[0]
        bottom.alignment = WD_ALIGN_PARAGRAPH.CENTER
        if footer:
            bottom.add_run(f"{footer}  |  ").font.color.rgb = RGBColor.from_string(MUTED)
        _page_number(bottom)

    def heading(self, text, level=1):
        self.document.add_heading(text, level=min(max(level, 1), 3))

    def paragraph(self, text):
        self.document.add_paragraph(str(text))

    def bullets(self, items, numbered=False):
        """Add a list. A nested list indents its items one level."""
        style = "List Number" if numbered else "List Bullet"

        def add(entries, level):
            for entry in entries:
                if isinstance(entry, (list, tuple)):
                    add(entry, level + 1)
                else:
                    suffix = f" {min(level, 3)}" if level > 1 else ""
                    self.document.add_paragraph(str(entry), style=f"{style}{suffix}")

        add(items, 1)

    def table(self, data):
        """Add a DataFrame or rows with a header as the first row."""
        rows = table_rows(data)
        table = self.document.add_table(rows=len(rows), cols=len(rows[0]))
        table.style = "Table Grid"
        table.autofit = False
        widths = [int(width) for width in column_widths(rows, self.width)]
        for column, width in zip(table.columns, widths):
            column.width = width
        for index, values in enumerate(rows):
            row = table.rows[index]
            # A row moves to the next page whole.
            row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
            for cell, value, width in zip(row.cells, values, widths):
                cell.width = width
                cell.text = value
                if index == 0:
                    fill = carl_brand.fill(NAVY)
                    _shade(cell, fill)
                    run = cell.paragraphs[0].runs[0] if cell.paragraphs[0].runs else None
                    if run:
                        run.font.bold = True
                        run.font.color.rgb = RGBColor.from_string(carl_brand.on(fill))
                elif index % 2 == 0:
                    _shade(cell, STRIPE)
        # The header row repeats on every page the table reaches.
        repeat = OxmlElement("w:tblHeader")
        table.rows[0]._tr.get_or_add_trPr().append(repeat)
        self.document.add_paragraph()

    def image(self, figure, caption=None):
        """Add a matplotlib figure or an image file, fitted to the page."""
        picture = self.document.add_picture(figure_png(figure))
        scale = min(1, self.width / picture.width, self.height * 0.8 / picture.height)
        picture.width, picture.height = int(picture.width * scale), int(picture.height * scale)
        if caption:
            self.document.add_paragraph(caption, style="Caption")

    def page_break(self):
        self.document.add_page_break()

    def save(self, path):
        """Save as .docx, or as .pdf."""
        save_office(path, ".docx", lambda target: self.document.save(str(target)))
