"""Hershey single-stroke vector fonts.

Single-stroke fonts are what a pen plotter wants: each glyph is a set of
polylines the pen traces once, rather than an outline that would need filling.
The glyph data is the original Hershey set (public domain, from the US National
Bureau of Standards), vendored as .jhf files in data/fonts/.

JHF format, per glyph record:
    cols 0-4    glyph number (ignored; position in the file is what indexes it)
    cols 5-7    number of coordinate pairs, INCLUDING the bearing pair
    then        that many 2-character pairs, each char encoded as ord(c) - ord('R')

The first pair is not a coordinate: it is the left and right side bearing. The
pair " R" is a pen-up, separating one stroke from the next. Y increases
downward, matching SVG and the AxiDraw's own axes.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from .geometry import Polyline

FONT_DIR = Path(__file__).resolve().parent.parent / "data" / "fonts"

# Friendly names for the faces we ship.
FONT_LABELS: Dict[str, str] = {
    "futural": "Sans",
    "futuram": "Sans Bold",
    "timesr": "Serif",
    "timesi": "Serif Italic",
    "timesib": "Serif Bold Italic",
    "rowmand": "Roman Duplex",
    "scripts": "Script",
    "scriptc": "Script Complex",
    "cursive": "Cursive",
    "gothgbt": "Gothic",
    "greek": "Greek",
    "symbolic": "Symbols",
}

DEFAULT_FONT = "futural"

# Fallback metrics if a file carries no header (classic Hershey values).
_DEFAULT_METRICS = {"define_cap_line": -12, "define_base_line": 9, "define_bottom_line": 16}


@dataclass
class Glyph:
    left: float = 0.0
    right: float = 0.0
    strokes: List[Polyline] = field(default_factory=list)

    @property
    def width(self) -> float:
        return self.right - self.left


@dataclass
class HersheyFont:
    name: str
    glyphs: Dict[str, Glyph]
    cap_line: float
    base_line: float
    bottom_line: float

    @property
    def cap_height(self) -> float:
        """Baseline to cap, in font units. The size the user asks for."""
        return self.base_line - self.cap_line

    @property
    def line_box(self) -> float:
        return self.bottom_line - self.cap_line

    def glyph(self, ch: str) -> Optional[Glyph]:
        return self.glyphs.get(ch)


def _decode(ch: str) -> float:
    return float(ord(ch) - ord("R"))


def _parse_records(body: str):
    """Yield (count, payload) records, tolerating glyphs wrapped across lines."""
    buf = body
    i = 0
    n = len(buf)
    while i < n:
        # Skip newlines between records.
        while i < n and buf[i] == "\n":
            i += 1
        if i + 8 > n:
            break
        count_str = buf[i + 5 : i + 8]
        i += 8
        try:
            count = int(count_str)
        except ValueError:
            # Malformed record: skip to the next line rather than derail.
            nl = buf.find("\n", i)
            if nl == -1:
                break
            i = nl + 1
            continue
        need = count * 2
        payload = []
        while len(payload) < need and i < n:
            c = buf[i]
            i += 1
            if c == "\n":            # a wrapped record continues on the next line
                continue
            payload.append(c)
        yield count, "".join(payload)


def parse_jhf(text: str) -> Tuple[List[Glyph], Dict]:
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

    glyphs: List[Glyph] = []
    for count, payload in _parse_records(body):
        if count < 1 or len(payload) < 2:
            continue
        g = Glyph(left=_decode(payload[0]), right=_decode(payload[1]))
        stroke: Polyline = []
        for k in range(1, count):
            a, b = payload[2 * k], payload[2 * k + 1]
            if a == " " and b == "R":          # pen up
                if len(stroke) >= 2:
                    g.strokes.append(stroke)
                elif len(stroke) == 1:
                    # A single-point stroke is a dot; keep it as a degenerate
                    # segment so it still marks the paper.
                    g.strokes.append([stroke[0], stroke[0]])
                stroke = []
                continue
            stroke.append((_decode(a), _decode(b)))
        if len(stroke) >= 2:
            g.strokes.append(stroke)
        elif len(stroke) == 1:
            g.strokes.append([stroke[0], stroke[0]])
        glyphs.append(g)
    return glyphs, metrics


@lru_cache(maxsize=None)
def load(name: str = DEFAULT_FONT) -> HersheyFont:
    """Load and cache a font by name."""
    path = FONT_DIR / f"{name}.jhf"
    if not path.exists():
        raise FileNotFoundError(f"no Hershey font {name!r} in {FONT_DIR}")
    glyph_list, metrics = parse_jhf(path.read_text(encoding="latin-1"))
    # These files hold 96 glyphs in ASCII order beginning at space.
    mapping = {chr(32 + i): g for i, g in enumerate(glyph_list) if 32 + i <= 126}
    return HersheyFont(
        name=name,
        glyphs=mapping,
        cap_line=float(metrics["define_cap_line"]),
        base_line=float(metrics["define_base_line"]),
        bottom_line=float(metrics["define_bottom_line"]),
    )


def available() -> List[Dict[str, str]]:
    """Faces present on disk, for the UI's font picker."""
    out = []
    for p in sorted(FONT_DIR.glob("*.jhf")):
        out.append({"name": p.stem, "label": FONT_LABELS.get(p.stem, p.stem)})
    return out
