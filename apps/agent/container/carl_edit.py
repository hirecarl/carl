"""Edit existing Office files and PDF forms without rebuilding them.

Office files are changed part by part inside the package, so formatting, images, charts
and formulas that are not edited stay byte for byte as they were.
"""

import io
import posixpath
import re
import zipfile
from datetime import date, datetime

from lxml import etree
from openpyxl.formula.translate import Translator
from openpyxl.utils.cell import column_index_from_string, coordinate_from_string
from pypdf import PdfReader, PdfWriter
from pypdf.generic import BooleanObject, NameObject, TextStringObject

MAX_ZIP_BYTES = 64 * 1024 * 1024
MAX_ZIP_ENTRIES = 2_000
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
TEXT_PARTS = re.compile(
    r"^(word/(document|header\d*|footer\d*|footnotes|endnotes|comments)"
    r"|ppt/(slides/slide|notesSlides/notesSlide)\d+)\.xml$"
)
PLACEHOLDER = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
CELL = re.compile(r"^[A-Z]{1,3}[1-9]\d{0,6}$")


def _xml(data):
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    return etree.fromstring(data, parser)


def _bytes(root):
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _read(source):
    with zipfile.ZipFile(source) as archive:
        entries = archive.infolist()
        size = sum(entry.file_size for entry in entries)
        if len(entries) > MAX_ZIP_ENTRIES or size > MAX_ZIP_BYTES:
            raise ValueError("The file is too large to edit.")
        return {entry.filename: archive.read(entry) for entry in entries}


def _write(target, parts):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in parts.items():
            archive.writestr(name, data)
    with open(target, "wb") as file:
        file.write(output.getvalue())


def _segments(paragraph, namespace):
    """The paragraph's text as (element or None, text); None marks a tab or line break."""
    tag = f"{{{namespace}}}"
    for element in paragraph.iter(f"{tag}t", f"{tag}tab", f"{tag}br"):
        owner = next(element.iterancestors(f"{tag}p"), None)
        if owner is not paragraph:
            continue
        if element.tag == f"{tag}t":
            yield element, element.text or ""
        # <w:tab> also defines tab stops; only the one inside a run is a character.
        elif namespace == A and element.tag == f"{tag}br":
            yield None, "\n"
        elif element.getparent().tag == f"{tag}r":
            yield None, "\t" if element.tag == f"{tag}tab" else "\n"


def _line_breaks(element, namespace):
    """Turn newlines in a replaced Word text into real line breaks."""
    first, *rest = (element.text or "").split("\n")
    element.text = first
    last = element
    for line in rest:
        brk = etree.Element(f"{{{namespace}}}br")
        text = etree.Element(f"{{{namespace}}}t")
        text.text = line
        text.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
        last.addnext(brk)
        brk.addnext(text)
        last = text


def _edit_paragraph(paragraph, namespace, find):
    """Apply find(text) -> [(start, end, replacement)] across the paragraph's runs."""
    segments = list(_segments(paragraph, namespace))
    text = "".join(value for _, value in segments)
    starts, position = [], 0
    for _, value in segments:
        starts.append(position)
        position += len(value)
    values = [value for _, value in segments]
    changed = set()
    applied = 0
    # From the end, so earlier offsets stay valid.
    for start, end, replacement in sorted(find(text), reverse=True):
        covered = [
            index
            for index, (_, value) in enumerate(segments)
            if starts[index] < end and starts[index] + len(value) > start
        ]
        if not covered or any(segments[index][0] is None for index in covered):
            continue
        applied += 1
        for index in reversed(covered):
            low = max(start - starts[index], 0)
            high = end - starts[index]
            insert = replacement if index == covered[0] else ""
            values[index] = values[index][:low] + insert + values[index][high:]
            changed.add(index)
    for index in changed:
        element = segments[index][0]
        element.text = values[index]
        if namespace == W:
            element.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
            _line_breaks(element, namespace)
        elif "\n" in values[index]:
            raise ValueError("Text in a presentation can't gain line breaks. Use one line.")
    return applied


def _edit_text(source, target, find):
    parts = _read(source)
    namespace = W if "word/document.xml" in parts else A
    if namespace == A and "ppt/presentation.xml" not in parts:
        raise ValueError("Only .docx and .pptx text can be edited.")
    for name in [name for name in parts if TEXT_PARTS.match(name)]:
        root = _xml(parts[name])
        applied = sum(
            _edit_paragraph(paragraph, namespace, find)
            for paragraph in root.iter(f"{{{namespace}}}p")
        )
        if applied:
            parts[name] = _bytes(root)
    _write(target, parts)


def replace_text(source, target, replacements):
    """Replace text in a .docx or .pptx file. Returns how often each old text was found.

    The new text takes the formatting of the first character it replaces.
    """
    counts = {old: 0 for old in replacements}
    if not all(counts):
        raise ValueError("The text to replace can't be empty.")
    pattern = re.compile("|".join(map(re.escape, sorted(counts, key=len, reverse=True))))

    def find(text):
        for match in pattern.finditer(text):
            counts[match[0]] += 1
            yield match.start(), match.end(), str(replacements[match[0]])

    _edit_text(source, target, find)
    return counts


def fill(source, target, values):
    """Fill {{name}} placeholders in a .docx or .pptx file. Returns the names left unfilled."""
    missing = set()

    def find(text):
        for match in PLACEHOLDER.finditer(text):
            if match[1] in values:
                yield match.start(), match.end(), str(values[match[1]])
            else:
                missing.add(match[1])

    _edit_text(source, target, find)
    return sorted(missing)


def _sheet_parts(parts):
    workbook = _xml(parts["xl/workbook.xml"])
    links = _xml(parts["xl/_rels/workbook.xml.rels"])
    targets = {link.get("Id"): link.get("Target") for link in links}
    sheets = {}
    for sheet in workbook.iter(f"{{{S}}}sheet"):
        path = targets[sheet.get(f"{{{R}}}id")]
        sheets[sheet.get("name")] = (
            path.lstrip("/") if path.startswith("/") else posixpath.normpath(f"xl/{path}")
        )
    return sheets


def _position(ref):
    letters, row = coordinate_from_string(ref)
    return row, column_index_from_string(letters)


def _row(data, number):
    for row in data.findall(f"{{{S}}}row"):
        current = row.get("r")
        if current is None:
            raise ValueError("This workbook's rows have no numbers, so it can't be edited.")
        if int(current) == number:
            return row
        if int(current) > number:
            new = etree.Element(f"{{{S}}}row", r=str(number))
            row.addprevious(new)
            return new
    return etree.SubElement(data, f"{{{S}}}row", r=str(number))


def _cell(sheet, ref):
    number, column = _position(ref)
    row = _row(sheet.find(f"{{{S}}}sheetData"), number)
    for cell in row.findall(f"{{{S}}}c"):
        current = _position(cell.get("r"))[1]
        if current == column:
            return cell
        if current > column:
            new = etree.Element(f"{{{S}}}c", r=ref)
            cell.addprevious(new)
            break
    else:
        new = etree.SubElement(row, f"{{{S}}}c", r=ref)
    for style in sheet.iter(f"{{{S}}}col"):
        if int(style.get("min")) <= column <= int(style.get("max")) and style.get("style"):
            new.set("s", style.get("style"))
    return new


def _unshare(sheet, cell):
    """Before overwriting the first cell of a shared formula, give the others their own."""
    formula = cell.find(f"{{{S}}}f")
    if formula is None:
        return
    if formula.get("t") == "array" and ":" in formula.get("ref", ""):
        raise ValueError(f"{cell.get('r')} starts an array formula and can't be overwritten.")
    if formula.get("t") != "shared" or formula.get("ref") is None:
        return
    origin = Translator(f"={formula.text}", origin=cell.get("r"))
    for other in sheet.iter(f"{{{S}}}c"):
        shared = other.find(f"{{{S}}}f")
        if other is cell or shared is None or shared.get("t") != "shared":
            continue
        if shared.get("si") != formula.get("si"):
            continue
        shared.text = origin.translate_formula(other.get("r"))[1:]
        shared.attrib.clear()


def _set(cell, value):
    for child in list(cell):
        cell.remove(child)
    cell.attrib.pop("t", None)
    if value is None:
        return
    if isinstance(value, str) and value.startswith("="):
        etree.SubElement(cell, f"{{{S}}}f").text = value[1:]
    elif isinstance(value, str):
        cell.set("t", "inlineStr")
        text = etree.SubElement(etree.SubElement(cell, f"{{{S}}}is"), f"{{{S}}}t")
        text.text = value
        text.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    elif isinstance(value, bool):
        cell.set("t", "b")
        etree.SubElement(cell, f"{{{S}}}v").text = "1" if value else "0"
    else:
        if isinstance(value, (date, datetime)):
            start = datetime(1899, 12, 30)
            moment = value if isinstance(value, datetime) else datetime(*value.timetuple()[:3])
            value = (moment.replace(tzinfo=None) - start).total_seconds() / 86_400
        number = float(value)
        if number != number or number in (float("inf"), float("-inf")):
            return
        etree.SubElement(cell, f"{{{S}}}v").text = (
            str(int(number)) if number.is_integer() else repr(number)
        )


def _recalculate(parts, sheets):
    """Drop cached formula results, which the edit made stale, and ask Excel to recompute."""
    for name in set(sheets.values()):
        if name not in parts:
            continue
        root = _xml(parts[name])
        stale = [
            value
            for cell in root.iter(f"{{{S}}}c")
            if cell.find(f"{{{S}}}f") is not None
            for value in cell.findall(f"{{{S}}}v")
        ]
        for value in stale:
            value.getparent().remove(value)
        if stale:
            parts[name] = _bytes(root)
    workbook = _xml(parts["xl/workbook.xml"])
    settings = workbook.find(f"{{{S}}}calcPr")
    if settings is None:
        settings = etree.Element(f"{{{S}}}calcPr")
        previous = [
            child
            for tag in ("sheets", "functionGroups", "externalReferences", "definedNames")
            for child in workbook.findall(f"{{{S}}}{tag}")
        ]
        previous[-1].addnext(settings)
    settings.set("fullCalcOnLoad", "1")
    parts["xl/workbook.xml"] = _bytes(workbook)
    # The calculation chain lists formula cells; Excel rebuilds it when it is absent.
    if parts.pop("xl/calcChain.xml", None) is None:
        return
    for name, attribute in (
        ("xl/_rels/workbook.xml.rels", "Target"),
        ("[Content_Types].xml", "PartName"),
    ):
        root = _xml(parts[name])
        for child in list(root):
            if child.get(attribute, "").endswith("calcChain.xml"):
                root.remove(child)
        parts[name] = _bytes(root)


def set_cells(source, target, values):
    """Set cells in an .xlsx file, keeping styles, formulas, charts and everything else.

    Keys are "B2" (first sheet) or "Sheet name!B2". A string starting with "=" is a
    formula, None clears the cell.
    """
    parts = _read(source)
    if "xl/workbook.xml" not in parts:
        raise ValueError("Only .xlsx cells can be edited.")
    sheets = _sheet_parts(parts)
    roots = {}
    for key, value in values.items():
        name, _, ref = key.rpartition("!")
        name = name[1:-1].replace("''", "'") if name.startswith("'") else name
        name = name or next(iter(sheets))
        ref = ref.replace("$", "").upper()
        if name not in sheets:
            raise ValueError(f"No sheet named {name!r}. Sheets: {', '.join(sheets)}.")
        if not CELL.match(ref):
            raise ValueError(f"{key!r} is not one cell, such as B2 or Sheet1!B2.")
        part = sheets[name]
        if part not in roots:
            roots[part] = _xml(parts[part])
        sheet = roots[part]
        cell = _cell(sheet, ref)
        _unshare(sheet, cell)
        _set(cell, value)
    for part, root in roots.items():
        parts[part] = _bytes(root)
    _recalculate(parts, sheets)
    _write(target, parts)


def _inherited(field, key):
    while field is not None:
        if key in field:
            return field[key]
        field = field["/Parent"].get_object() if "/Parent" in field else None
    return None


def _widgets(page):
    """(name, field, widget) for every form field widget on the page."""
    for reference in page.get("/Annots", []):
        widget = reference.get_object()
        if widget.get("/Subtype") != "/Widget":
            continue
        field = widget
        # A widget without its own name is one button of the field above it.
        while "/T" not in field and "/Parent" in field:
            field = field["/Parent"].get_object()
        names, node = [], field
        while node is not None:
            if "/T" in node:
                names.append(str(node["/T"]))
            node = node["/Parent"].get_object() if "/Parent" in node else None
        if names:
            yield ".".join(reversed(names)), field, widget


def _states(widget):
    appearance = widget.get("/AP", {}).get("/N", {})
    return [str(state)[1:] for state in appearance if state != "/Off"]


def form_fields(source):
    """The PDF's fields, each with name, type (text, checkbox, radio, choice), value, options."""
    fields = {}
    widgets = (found for page in PdfReader(source).pages for found in _widgets(page))
    for name, field, widget in widgets:
        kind = _inherited(field, "/FT")
        flags = int(_inherited(field, "/Ff") or 0)
        entry = fields.get(name)
        if entry is None:
            kind = {"/Tx": "text", "/Ch": "choice", "/Sig": "signature", "/Btn": "checkbox"}.get(
                kind, "other"
            )
            if kind == "checkbox" and flags & (1 << 16):
                kind = "button"
            elif kind == "checkbox" and flags & (1 << 15):
                kind = "radio"
            value = _inherited(field, "/V")
            value = None if value is None else str(value)
            if kind in ("checkbox", "radio") and value is not None:
                value = value.lstrip("/")
            entry = fields[name] = {"name": name, "type": kind, "value": value, "options": []}
        if entry["type"] in ("checkbox", "radio"):
            entry["options"] += [s for s in _states(widget) if s not in entry["options"]]
        elif entry["type"] == "choice" and not entry["options"]:
            entry["options"] = [
                str(option[0] if isinstance(option, list) else option)
                for option in _inherited(field, "/Opt") or []
            ]
    return list(fields.values())


def fill_form(source, target, values):
    """Fill PDF form fields by name. Checkboxes take True or False, radios an option name."""
    known = {field["name"]: field for field in form_fields(source)}
    unknown = sorted(set(values) - set(known))
    if unknown:
        raise ValueError(f"No such fields: {', '.join(unknown)}. See form_fields().")
    selected = {}
    for name, value in values.items():
        kind, options = known[name]["type"], known[name]["options"]
        if kind in ("checkbox", "radio"):
            if value is True and kind == "checkbox" and options:
                value = options[0]
            elif value in (False, None):
                value = "Off"
            if value != "Off" and value not in options:
                raise ValueError(f"{name!r} takes one of: {', '.join(options)}, or False.")
        elif kind == "choice" and options and str(value) not in options:
            raise ValueError(f"{name!r} takes one of: {', '.join(options)}.")
        elif kind not in ("text", "choice"):
            raise ValueError(f"{name!r} is a {kind} field and can't be filled.")
        selected[name] = "" if value is None else str(value)
    reader = PdfReader(source)
    writer = PdfWriter()
    writer.clone_reader_document_root(reader)
    drawn = set()
    for page in writer.pages:
        # pypdf matches by the last part of a name, so it only draws names that are unique.
        owners = {}
        for name, field, _ in _widgets(page):
            owners.setdefault(str(field["/T"]), set()).add(name)
        texts = {
            str(field["/T"]): selected[name]
            for name, field, _ in _widgets(page)
            if name in selected
            and known[name]["type"] in ("text", "choice")
            and len(owners[str(field["/T"])]) == 1
        }
        drawn.update(name for name, field, _ in _widgets(page) if str(field["/T"]) in texts)
        if texts:
            writer.update_page_form_field_values(page, texts)
    for name, field, widget in (found for page in writer.pages for found in _widgets(page)):
        if name not in selected:
            continue
        if known[name]["type"] in ("checkbox", "radio"):
            state = selected[name]
            field[NameObject("/V")] = NameObject(f"/{state}")
            shown = state if state in _states(widget) else "Off"
            widget[NameObject("/AS")] = NameObject(f"/{shown}")
        else:
            field[NameObject("/V")] = TextStringObject(selected[name])
            if name not in drawn and "/AP" in widget:
                # An old drawing would hide the new value; without one the viewer redraws.
                del widget[NameObject("/AP")]
    # Viewers redraw the fields from their values.
    writer._root_object["/AcroForm"][NameObject("/NeedAppearances")] = BooleanObject(True)
    with open(target, "wb") as file:
        writer.write(file)
