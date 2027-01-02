"""Tests for the Office helpers. They run inside the sandbox image: pnpm test:container."""

import base64
import io
import json
import os
import subprocess
import tempfile
import unittest
import zipfile
from contextlib import redirect_stdout

import matplotlib

matplotlib.use("Agg")

from docx import Document as open_docx
from docx.shared import Pt
from matplotlib import pyplot
from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.styles import Font
from pandas import DataFrame
from pptx import Presentation
from pptx.util import Emu
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, TextStringObject
from reportlab.pdfgen.canvas import Canvas

import carl_brand
from carl_check import check
from carl_deck import Deck
from carl_docx import Document
from carl_edit import fill, fill_form, form_fields, replace_text, set_cells
from carl_report import Report

LONG = "Revenue grew because more teams renewed their plans and added seats during the quarter."


def figure():
    chart, axes = pyplot.subplots()
    axes.plot([1, 2, 3], [2, 4, 3])
    return chart


def quietly(call, *arguments):
    output = io.StringIO()
    with redirect_stdout(output):
        return call(*arguments), output.getvalue()


def part(path, name):
    with zipfile.ZipFile(path) as archive:
        return archive.read(name)


class Folder(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(folder.name)


class DocumentTest(Folder):
    def build(self):
        document = Document("Quarterly report", header="Confidential", footer="Finance")
        document.heading("Summary")
        document.paragraph("Revenue grew.")
        document.bullets(["North", ["Oslo"]])
        document.bullets(["First"], numbered=True)
        document.table(DataFrame({"week": [1, 2], "revenue": [100, 120]}))
        document.image(figure(), caption="Revenue by week")
        document.save("report.docx")
        return document

    def test_builds_the_content_and_passes_the_check(self):
        self.build()
        saved = open_docx("report.docx")
        styles = [paragraph.style.name for paragraph in saved.paragraphs]
        for style in ("Title", "Heading 1", "List Bullet", "List Bullet 2", "List Number"):
            self.assertIn(style, styles)
        self.assertEqual(saved.tables[0].cell(2, 1).text, "120")
        self.assertEqual(len(saved.inline_shapes), 1)
        self.assertEqual(saved.sections[0].header.paragraphs[0].text, "Confidential")
        self.assertIn(b"PAGE", part("report.docx", "word/footer1.xml"))
        self.assertEqual(quietly(check, "report.docx")[0], [])

    def test_saves_pdf_and_refuses_other_types(self):
        document = self.build()
        document.save("report.pdf")
        self.assertIn("Quarterly report", PdfReader("report.pdf").pages[0].extract_text())
        with self.assertRaises(ValueError):
            document.save("report.doc")


class DeckTest(Folder):
    def build(self):
        deck = Deck("Quarterly review", "October to December")
        deck.section("Results")
        deck.bullets("Highlights", [LONG] * 20 + [["Detail"]])
        rows = [["Customer", "Note"], *([f"Customer {index}", LONG] for index in range(30))]
        deck.table("Customers", rows)
        deck.chart("Revenue", ["Oct", "Nov"], {"North": [1, 2], "South": [2, None]})
        deck.chart("Share", ["A", "B"], {"Share": [60, 40]}, kind="pie")
        deck.two_columns("Compare", ["Faster", "Cheaper"], DataFrame({"a": [1], "b": [2]}))
        deck.two_columns("Trend", figure(), [LONG])
        deck.image("Picture", figure(), caption="Weekly")
        deck.save("deck.pptx")
        return deck

    def test_splits_long_content_and_stays_on_the_slide(self):
        self.build()
        slides = Presentation("deck.pptx").slides
        titles = [slide.shapes.title.text for slide in slides]
        self.assertIn("Highlights (cont.)", titles)
        self.assertIn("Customers (cont.)", titles)
        rows = sum(
            len(shape.table.rows) - 1
            for slide in slides
            for shape in slide.shapes
            if shape.has_table and shape.table.cell(0, 0).text == "Customer"
        )
        self.assertEqual(rows, 30)
        problems, output = quietly(check, "deck.pptx")
        self.assertEqual(problems, [])
        self.assertIn(f"Checked {len(titles)} rendered pages", output)

    def test_saves_a_pdf_deck(self):
        deck = self.build()
        deck.save("deck.pdf")
        pages = PdfReader("deck.pdf").pages
        self.assertEqual(len(pages), len(deck.presentation.slides))
        self.assertAlmostEqual(float(pages[0].mediabox.width), 960, delta=1)

    def test_refuses_content_that_cannot_fit(self):
        deck = Deck("Title")
        for call in (
            lambda: deck.bullets("A", [LONG * 40]),
            lambda: deck.bullets(LONG * 5, ["a"]),
            lambda: deck.two_columns("B", [LONG] * 20, ["a"]),
            lambda: deck.table("C", [list(range(11))]),
            lambda: deck.table("D", [["a"], [LONG * 80]]),
            lambda: deck.chart("E", ["a"], {"s": [1, 2]}),
            lambda: deck.chart("F", ["a"], {"s": [1]}, kind="radar"),
        ):
            with self.assertRaises(ValueError):
                call()

    def test_check_reports_overflow_offslide_and_empty_slides(self):
        deck = Deck("Title")
        deck.bullets("Small", ["a"])
        deck.presentation.save("bad.pptx")
        presentation = Presentation("bad.pptx")
        body = presentation.slides[1].placeholders[1]
        body.text = LONG * 30
        title = presentation.slides[1].shapes.title
        title.left = Emu(presentation.slide_width)
        presentation.slides.add_slide(presentation.slide_layouts[6])
        presentation.save("bad.pptx")
        problems = "\n".join(quietly(check, "bad.pptx")[0])
        self.assertIn("outside the slide", problems)
        self.assertIn("more text than fits", problems)
        self.assertIn("Slide 3 is empty", problems)


class TextEditTest(Folder):
    def test_replaces_across_runs_and_keeps_formatting(self):
        document = open_docx()
        paragraph = document.add_paragraph("Dear ")
        paragraph.add_run("{{na").bold = True
        paragraph.add_run("me}}").italic = True
        paragraph.add_run(", welcome to Northwind.").font.size = Pt(20)
        document.add_table(rows=1, cols=1).cell(0, 0).text = "Plan: {{plan}}"
        document.sections[0].header.paragraphs[0].text = "For {{ name }}"
        document.save("letter.docx")
        missing = fill("letter.docx", "filled.docx", {"name": "Ann\nLee"})
        self.assertEqual(missing, ["plan"])
        saved = open_docx("filled.docx")
        runs = saved.paragraphs[0].runs
        self.assertEqual(runs[1].text, "Ann\nLee")
        self.assertTrue(runs[1].bold)
        self.assertEqual(runs[3].font.size, Pt(20))
        self.assertEqual(saved.sections[0].header.paragraphs[0].text, "For Ann\nLee")
        counts = replace_text("filled.docx", "filled.docx", {"Northwind": "Contoso", "zzz": "y"})
        self.assertEqual(counts, {"Northwind": 1, "zzz": 0})
        self.assertIn("Contoso", open_docx("filled.docx").paragraphs[0].text)
        self.assertEqual(part("filled.docx", "word/styles.xml"), part("letter.docx", "word/styles.xml"))
        _, output = quietly(check, "filled.docx")
        self.assertIn("Unfilled placeholders: plan", output)

    def test_replaces_in_slides(self):
        deck = Deck("Plan for {{team}}")
        deck.table("Numbers", [["Team"], ["{{team}}"]])
        deck.save("deck.pptx")
        self.assertEqual(fill("deck.pptx", "out.pptx", {"team": "Sales"}), [])
        slides = Presentation("out.pptx").slides
        self.assertEqual(slides[0].shapes.title.text, "Plan for Sales")
        self.assertEqual(slides[0].shapes.title.text_frame.paragraphs[0].runs[0].font.bold, None)
        with self.assertRaises(ValueError):
            replace_text("out.pptx", "out.pptx", {"Sales": "a\nb"})
        with self.assertRaises(ValueError):
            replace_text("out.pptx", "out.pptx", {"": "a"})


class CellEditTest(Folder):
    def setUp(self):
        super().setUp()
        workbook = Workbook()
        sheet = workbook.active
        sheet.title = "Sales data"
        sheet.append(["week", "revenue"])
        sheet.append([1, 100])
        sheet.append([2, 200])
        sheet["B4"] = "=SUM(B2:B3)"
        sheet["B2"].font = Font(bold=True)
        chart = BarChart()
        chart.add_data(Reference(sheet, min_col=2, min_row=2, max_row=3))
        sheet.add_chart(chart, "D2")
        workbook.save("book.xlsx")

    def test_keeps_styles_formulas_and_charts(self):
        set_cells(
            "book.xlsx",
            "out.xlsx",
            {"B2": 150, "'Sales data'!A5": "Total", "C2": "=B2*2", "D9": True, "A3": None},
        )
        sheet = load_workbook("out.xlsx")["Sales data"]
        self.assertEqual(sheet["B2"].value, 150)
        self.assertTrue(sheet["B2"].font.bold)
        self.assertEqual(sheet["B4"].value, "=SUM(B2:B3)")
        self.assertEqual(sheet["C2"].value, "=B2*2")
        self.assertEqual(sheet["A5"].value, "Total")
        self.assertIs(sheet["D9"].value, True)
        self.assertIsNone(sheet["A3"].value)
        for name in ("xl/charts/chart1.xml", "xl/styles.xml"):
            self.assertEqual(part("out.xlsx", name), part("book.xlsx", name))
        self.assertIn(b'fullCalcOnLoad="1"', part("out.xlsx", "xl/workbook.xml"))

    def test_gives_shared_formula_cells_their_own_formula(self):
        parts = {}
        with zipfile.ZipFile("book.xlsx") as archive:
            parts = {name: archive.read(name) for name in archive.namelist()}
        sheet = parts["xl/worksheets/sheet1.xml"].decode()
        sheet = sheet.replace(
            '<c r="B4">', '<c r="C2"><f t="shared" ref="C2:C3" si="0">B2*2</f><v>200</v></c><c r="Z4">'
        ).replace('<row r="4"><c r="C2">', '<row r="4"><c r="A4">')
        sheet = sheet.replace(
            "</c></row><row r=\"3\">",
            '</c><c r="C2"><f t="shared" ref="C2:C3" si="0">B2*2</f><v>200</v></c></row><row r="3">',
        ).replace(
            '</c></row><row r="4">', '</c><c r="C3"><f t="shared" si="0"/><v>400</v></c></row><row r="4">'
        )
        sheet = sheet[: sheet.index('<row r="4">')] + sheet[sheet.index("</sheetData>") :]
        parts["xl/worksheets/sheet1.xml"] = sheet.encode()
        with zipfile.ZipFile("shared.xlsx", "w") as archive:
            for name, data in parts.items():
                archive.writestr(name, data)
        set_cells("shared.xlsx", "out.xlsx", {"C2": 1})
        saved = load_workbook("out.xlsx").active
        self.assertEqual((saved["C2"].value, saved["C3"].value), (1, "=B3*2"))
        self.assertNotIn(b"<v>400</v>", part("out.xlsx", "xl/worksheets/sheet1.xml"))

    def test_refuses_unknown_sheets_and_ranges(self):
        for key in ("Other!A1", "A1:B2"):
            with self.assertRaises(ValueError):
                set_cells("book.xlsx", "out.xlsx", {key: 1})


class FormTest(Folder):
    def setUp(self):
        super().setUp()
        canvas = Canvas("form.pdf")
        canvas.drawString(50, 800, "Form")
        canvas.acroForm.textfield(name="name", x=50, y=700, width=200, height=20)
        canvas.acroForm.checkbox(name="agree", x=50, y=650)
        canvas.acroForm.radio(name="plan", value="free", x=50, y=600, selected=False)
        canvas.acroForm.radio(name="plan", value="team", x=90, y=600, selected=False)
        canvas.acroForm.choice(
            name="country", options=["Norway", "Ghana"], value="Norway", x=50, y=550, width=100
        )
        canvas.save()

    def test_lists_and_fills_fields(self):
        fields = {field["name"]: field for field in form_fields("form.pdf")}
        self.assertEqual(
            {name: field["type"] for name, field in fields.items()},
            {"name": "text", "agree": "checkbox", "plan": "radio", "country": "choice"},
        )
        self.assertEqual(fields["plan"]["options"], ["free", "team"])
        self.assertEqual(fields["country"]["options"], ["Norway", "Ghana"])
        values = {"name": "Ann Lee", "agree": True, "plan": "team", "country": "Ghana"}
        fill_form("form.pdf", "filled.pdf", values)
        filled = {field["name"]: field["value"] for field in form_fields("filled.pdf")}
        self.assertEqual(filled, {**values, "agree": fields["agree"]["options"][0]})
        subprocess.run(["pdftoppm", "-r", "72", "-png", "filled.pdf", "page"], check=True)
        text = subprocess.run(
            ["pdftotext", "filled.pdf", "-"], check=True, capture_output=True, text=True
        ).stdout
        self.assertIn("Ann Lee", text)

    def test_keeps_same_named_fields_in_different_rows_apart(self):
        canvas = Canvas("rows.pdf")
        canvas.drawString(50, 800, "Rows")
        for index in (1, 2):
            canvas.acroForm.textfield(name=f"cell{index}", x=50, y=100 * index, width=200)
        canvas.save()
        writer = PdfWriter()
        writer.clone_reader_document_root(PdfReader("rows.pdf"))
        top = writer._root_object["/AcroForm"]["/Fields"]
        for index, reference in enumerate(list(top)):
            parent = DictionaryObject({NameObject("/T"): TextStringObject(f"row{index}")})
            parent[NameObject("/Kids")] = ArrayObject([reference])
            field = reference.get_object()
            field[NameObject("/T")] = TextStringObject("name")
            field[NameObject("/Parent")] = top[index] = writer._add_object(parent)
        with open("rows.pdf", "wb") as file:
            writer.write(file)
        fill_form("rows.pdf", "filled.pdf", {"row1.name": "Second"})
        values = {field["name"]: field["value"] for field in form_fields("filled.pdf")}
        self.assertEqual(values, {"row0.name": "", "row1.name": "Second"})

    def test_refuses_unknown_fields_and_values(self):
        for values in ({"nope": 1}, {"plan": "gold"}, {"country": "Chile"}):
            with self.assertRaises(ValueError):
                fill_form("form.pdf", "filled.pdf", values)


def read(path):
    with open(path, "rb") as file:
        return file.read()


def png():
    picture = io.BytesIO()
    chart = pyplot.figure(figsize=(2, 0.5))
    chart.savefig(picture, format="png")
    pyplot.close(chart)
    return picture.getvalue()


class BrandTest(Folder):
    def setUp(self):
        super().setUp()
        os.mkdir("brand")
        with open("brand/logo.png", "wb") as file:
            file.write(png())
        with open("brand/brand.json", "w", encoding="utf-8") as file:
            kit = {"colors": ["#aa1122", "#33bb44"], "font": "Inter", "logo": "logo.png"}
            json.dump(kit, file)
        self.addCleanup(setattr, carl_brand, "_off", False)

    def build(self):
        deck = Deck("Review")
        deck.table("Numbers", [["Plan", "Seats"], ["Team", "12"]])
        for kind in ("bar", "line", "pie"):
            deck.chart(kind, ["Q1", "Q2", "Q3"], {"Seats": [1, 2, 3]}, kind=kind)
        deck.save("deck.pptx")
        document = Document("Notes")
        document.table([["Plan", "Seats"], ["Team", "12"]])
        document.save("notes.docx")
        report = Report("Report")
        report.heading("Numbers")
        report.table([["Plan", "Seats"], ["Team", "12"]])
        report.save("report.pdf")

    def test_applies_colours_font_and_logo(self):
        self.build()
        with zipfile.ZipFile("deck.pptx") as archive:
            xml = b"".join(archive.read(name) for name in archive.namelist() if ".xml" in name)
        self.assertIn(b"AA1122", xml)
        self.assertIn(b'<a:latin typeface="Inter"', xml)
        self.assertIn(b"AA1122", part("notes.docx", "word/styles.xml"))
        self.assertIn(b"AA1122", part("notes.docx", "word/document.xml"))
        for path, folder in (("deck.pptx", "ppt/media/"), ("notes.docx", "word/media/")):
            with zipfile.ZipFile(path) as archive:
                self.assertTrue(any(name.startswith(folder) for name in archive.namelist()), path)
        self.assertIn(b"/Subtype /Image", read("report.pdf"))

    def test_leaves_files_plain_when_switched_off(self):
        carl_brand.off()
        self.build()
        self.assertNotIn(b"AA1122", part("notes.docx", "word/styles.xml"))
        self.assertNotIn(b"Inter", part("notes.docx", "word/styles.xml"))
        with zipfile.ZipFile("deck.pptx") as archive:
            self.assertFalse([n for n in archive.namelist() if n.startswith("ppt/media/")])
        self.assertNotIn(b"/Subtype /Image", read("report.pdf"))


class RunnerTest(unittest.TestCase):
    """analysis.py end to end, with its resource limits, as the carl user."""

    def run_code(self, code, brand=None):
        request = {"task": "office-test", "code": code, "inputs": [], "timeout": 120}
        if brand:
            request["brand"] = brand
        done = subprocess.run(
            ["python3", "-I", "/usr/local/lib/carl/analysis.py"],
            input=json.dumps(request),
            capture_output=True,
            text=True,
            check=True,
            user="carl",
            group="carl",
            extra_groups=[],
        )
        return json.loads(done.stdout)

    def test_hands_the_brand_to_the_script_and_to_matplotlib(self):
        brand = {
            "colors": ["#aa1122"],
            "font": "Inter",
            "logo": {"type": "png", "base64": base64.b64encode(png()).decode()},
        }
        code = (
            "import carl_brand, matplotlib\n"
            "print(carl_brand.colors(), carl_brand.font(None), carl_brand.logo())\n"
            "print(matplotlib.rcParams['axes.prop_cycle'].by_key()['color'][0])\n"
        )
        result = self.run_code(code, brand)
        self.assertEqual(result["exitCode"], 0, result["stderr"])
        self.assertEqual(result["stdout"], "['AA1122'] Inter brand/logo.png\n#aa1122\n")
        # The next run of a workspace without a kit starts clean.
        self.assertIn("[] None None", self.run_code(code)["stdout"])

    def test_builds_renders_and_returns_office_files(self):
        result = self.run_code(
            "from carl_deck import Deck\n"
            "from carl_docx import Document\n"
            "from carl_check import check\n"
            "deck = Deck('Review'); deck.bullets('Points', ['One'])\n"
            "deck.save('out/deck.pptx'); deck.save('out/deck.pdf')\n"
            "document = Document('Notes'); document.save('out/notes.docx')\n"
            "check('out/deck.pptx'); check('out/notes.docx')\n"
            "open('out/broken.docx', 'w').write('not a zip')\n"
            "open('out/huge.pptx', 'wb').write(bytes(4 * 1024 * 1024 + 1))\n"
        )
        self.assertEqual(result["exitCode"], 0, result["stderr"])
        self.assertEqual(result["stdout"].count("No problems found."), 2, result["stdout"])
        self.assertEqual(
            [file["name"] for file in result["files"]], ["deck.pdf", "deck.pptx", "notes.docx"]
        )
        self.assertTrue(base64.b64decode(result["files"][1]["base64"]).startswith(b"PK"))
        self.assertEqual(
            result["skipped"],
            ["broken.docx: not a valid .docx file", "huge.pptx: files can be up to 4 MiB"],
        )

    def test_returns_a_web_page_with_its_chart(self):
        result = self.run_code(
            "from matplotlib import pyplot\n"
            "pyplot.plot([1, 2, 3]); pyplot.savefig('out/chart.png')\n"
            "open('out/report.html', 'w').write('<h1>Report</h1><img src=\"chart.png\">')\n"
            "open('out/app.js', 'w').write('alert(1)')\n"
        )
        self.assertEqual(result["exitCode"], 0, result["stderr"])
        self.assertEqual([file["name"] for file in result["files"]], ["chart.png", "report.html"])
        self.assertEqual(
            base64.b64decode(result["files"][1]["base64"]),
            b'<h1>Report</h1><img src="chart.png">',
        )
        self.assertEqual(result["skipped"], ["app.js: .js files are not attached"])


if __name__ == "__main__":
    unittest.main()
