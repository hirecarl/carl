"""The workspace's brand kit, which Carl writes to brand/ in the task's folder."""

import json
from pathlib import Path

_off = False


def off():
    """Make files without the brand, for a member who asks for that."""
    global _off
    _off = True
    import matplotlib

    matplotlib.rcParams["axes.prop_cycle"] = matplotlib.rcParamsDefault["axes.prop_cycle"]


def _kit():
    if _off:
        return {}
    try:
        return json.loads(Path("brand/brand.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def colors():
    """The brand colours as RRGGBB, most important first."""
    return [color.lstrip("#").upper() for color in _kit().get("colors", [])]


def _light(color):
    red, green, blue = (int(color[index : index + 2], 16) for index in (0, 2, 4))
    return 0.299 * red + 0.587 * green + 0.114 * blue > 160


def fill(default):
    """A background for headers and covers."""
    return (colors() or [default])[0]


def accent(default):
    """A second colour for small details."""
    found = colors()
    return found[1] if len(found) > 1 else (found or [default])[0]


def ink(default):
    """The brand colour for text on white, unless it is too light to read."""
    color = fill(default)
    return default if _light(color) else color


def on(color, default="FFFFFF"):
    """A readable text colour on a background of this colour."""
    return "111827" if _light(color) else default


def font(default):
    return _kit().get("font") or default


def logo():
    """The logo's path, or None."""
    name = _kit().get("logo")
    path = Path("brand") / name if name else None
    return path if path and path.is_file() else None
