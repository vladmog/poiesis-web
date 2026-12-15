"""Single-stroke text, read straight from the vendored Hershey fonts.

A pen plotter cannot fill an outline, so type has to be strokes the nib traces
once. `data/fonts/*.jhf` already holds the Hershey set for exactly that reason,
and Poiesis has its own reader for it in `poiesis/hershey.py`.

This is a second, smaller reader of the same files. That duplication is on
purpose: the rule for a generator is that it imports nothing from Poiesis, which
is what lets `python guitar_tab.py` run on its own with the app shut down. The
metric matches `poiesis/text_source.py` - a requested size is **cap height**, so
asking for 0.1in gives digits 0.1in tall - so text drawn here is the same size as
text laid out anywhere else in the app.

JHF format, per glyph record:
    cols 0-4   glyph number (ignored; position in the file is the index)
    cols 5-7   number of coordinate pairs, INCLUDING the leading bearing pair
    then       that many 2-character pairs, each char decoded as ord(c) - ord('R')
The first pair is the left and right side bearing, not a coordinate. The pair
" R" lifts the pen. Y increases downward, which is already Poiesis's convention.
"""
from __future__ import annotations

import json
import pathlib
from typing import Dict, List, Optional, Tuple

Point = Tuple[float, float]
Polyline = List[Point]

# generators/_fretboard/ -> generators/ -> poiesis_v01/ -> data/fonts
FONT_DIR = pathlib.Path(__file__).resolve().parent.parent.parent / "data" / "fonts"

DEFAULT_FONT = "futural"

# Classic Hershey values, used when a file carries no header line.
_DEFAULT_METRICS = {"define_cap_line": -12, "define_base_line": 9,
                    "define_bottom_line": 16}

_CACHE: Dict[str, "Font"] = {}


class Glyph:
    __slots__ = ("left", "right", "strokes")

    def __init__(self, left: float = 0.0, right: float = 0.0):
        self.left = left
        self.right = right
        self.strokes: List[Polyline] = []

    @property
    def width(self) -> float:
        return self.right - self.left


class Font:
    def __init__(self, name: str, glyphs: Dict[str, Glyph], cap: float,
                 base: float, bottom: float):
        self.name = name
        self.glyphs = glyphs
        self.cap_line = cap
        self.base_line = base
        self.bottom_line = bottom

    @property
    def cap_height(self) -> float:
        """Baseline to cap, in font units - the size the caller asks for."""
        return self.base_line - self.cap_line

    def glyph(self, ch: str) -> Optional[Glyph]:
        return self.glyphs.get(ch)


def _decode(ch: str) -> float:
    return float(ord(ch) - ord("R"))


def _records(body: str):
    """Yield (count, payload), tolerating glyphs wrapped across lines."""
    i, n = 0, len(body)
    while i < n:
        while i < n and body[i] == "\n":
            i += 1
        if i + 8 > n:
            break
        count_str = body[i + 5:i + 8]
        i += 8
        try:
            count = int(count_str)
        except ValueError:
            nl = body.find("\n", i)
            if nl == -1:
                break
            i = nl + 1
            continue
        payload: List[str] = []
        while len(payload) < count * 2 and i < n:
            c = body[i]
            i += 1
            if c == "\n":
                continue
            payload.append(c)
        yield count, "".join(payload)


def load(name: str = DEFAULT_FONT) -> Font:
    if name in _CACHE:
        return _CACHE[name]
    path = FONT_DIR / f"{name}.jhf"
    if not path.exists():
        raise FileNotFoundError(f"no Hershey font {name!r} in {FONT_DIR}")
    text = path.read_text(encoding="latin-1")

    lines = text.split("\n")
    metrics = dict(_DEFAULT_METRICS)
    if lines and lines[0].startswith("#"):
        try:
            metrics.update(json.loads(lines[0][1:]))
        except (ValueError, TypeError):
            pass
        body = "\n".join(lines[1:])
    else:
        body = text

    glyph_list: List[Glyph] = []
    for count, payload in _records(body):
        if count < 1 or len(payload) < 2:
            continue
        g = Glyph(left=_decode(payload[0]), right=_decode(payload[1]))
        stroke: Polyline = []
        for k in range(1, count):
            a, b = payload[2 * k], payload[2 * k + 1]
            if a == " " and b == "R":
                if len(stroke) == 1:
                    stroke.append(stroke[0])       # a dot still marks the paper
                if len(stroke) >= 2:
                    g.strokes.append(stroke)
                stroke = []
                continue
            stroke.append((_decode(a), _decode(b)))
        if len(stroke) == 1:
            stroke.append(stroke[0])
        if len(stroke) >= 2:
            g.strokes.append(stroke)
        glyph_list.append(g)

    # These files hold 96 glyphs in ASCII order beginning at space.
    mapping = {chr(32 + i): g for i, g in enumerate(glyph_list) if 32 + i <= 126}
    font = Font(name, mapping,
                float(metrics["define_cap_line"]),
                float(metrics["define_base_line"]),
                float(metrics["define_bottom_line"]))
    _CACHE[name] = font
    return font


def available() -> List[str]:
    return sorted(p.stem for p in FONT_DIR.glob("*.jhf"))


def measure(text: str, size: float, font: str = DEFAULT_FONT,
            tracking: float = 0.0) -> float:
    """The advance width of `text`, without building any strokes.

    Cheap on purpose: the tab renderer measures every fret number *before* it
    draws the string lines, so it knows where to leave a hole for it.
    """
    f = load(font)
    unit = size / f.cap_height if f.cap_height else 0.0
    total = 0.0
    for ch in text:
        g = f.glyph(ch)
        if g is None:
            g = f.glyph(" ")
        if g is None:
            continue
        total += g.width * unit + tracking
    return max(0.0, total - tracking if text else 0.0)


def text(s: str, x: float, y: float, size: float, font: str = DEFAULT_FONT,
         anchor: str = "start", baseline: str = "alphabetic",
         tracking: float = 0.0) -> List[Polyline]:
    """Lay out `s` as polylines.

    `size` is cap height in the caller's units. `anchor` is start / middle / end;
    `baseline` is alphabetic / middle / top / bottom, where middle centres the
    cap box - which is what you want when putting a digit on a line.
    """
    f = load(font)
    unit = size / f.cap_height if f.cap_height else 0.0
    if unit <= 0:
        return []

    width = measure(s, size, font, tracking)
    if anchor == "middle":
        x -= width / 2.0
    elif anchor == "end":
        x -= width

    if baseline == "middle":
        y += size / 2.0
    elif baseline == "top":
        y += size
    elif baseline == "bottom":
        pass

    out: List[Polyline] = []
    pen = x
    for ch in s:
        g = f.glyph(ch) or f.glyph(" ")
        if g is None:
            continue
        for stroke in g.strokes:
            out.append([(pen + (px - g.left) * unit,
                         y + (py - f.base_line) * unit) for px, py in stroke])
        pen += g.width * unit + tracking
    return out
