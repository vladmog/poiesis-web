"""One system of tablature: the staff, the fret numbers, the technique marks.

The detail that makes or breaks legibility is that a fret number must sit in a
**hole** in its string line rather than on top of it. So every system is drawn in
two passes: measure all the digits first, collect the gaps they need, then draw
the string lines around them with `geom.gapped_line`.

Horizontal position comes from the source column, scaled. ASCII tab has no
notated rhythm - its spacing *is* its rhythm - so honouring the column is what
keeps the phrasing the page had.
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

from . import geom
from . import stroke_text as st
from .tabdoc import Event, System, TabDoc

Polyline = geom.Polyline

# How much clear space a digit gets either side of it, as a fraction of its size.
GAP_PAD = 0.34

# Technique marks that arc over the gap between two notes.
SLUR_TECHS = ("h", "p")
SLIDE_TECHS = ("/", "\\", "s")


class StaffStyle:
    """Everything about how a system looks, in inches."""

    def __init__(self, string_gap: float = 0.16, size: float = 0.09,
                 font: str = st.DEFAULT_FONT, techniques: bool = True,
                 annotation_size: float = 0.0):
        self.string_gap = float(string_gap)
        self.size = float(size)
        self.font = font
        self.techniques = bool(techniques)
        self.annotation_size = float(annotation_size or size * 1.15)

    def height(self, strings: int) -> float:
        return self.string_gap * max(0, strings - 1)


def system_width(system: System, col_width: float) -> float:
    return max(1, system.width) * col_width


def draw_system(doc: TabDoc, system: System, style: StaffStyle,
                col_width: float, x0: float = 0.0, y0: float = 0.0
                ) -> List[Polyline]:
    """Draw one system with its top string at `y0`."""
    strings = doc.strings
    width = system_width(system, col_width)
    g = geom.Group()

    def col_x(col: float) -> float:
        return x0 + col * col_width

    # Pass one: where every number goes, and how much room it needs.
    gaps: Dict[int, List[Tuple[float, float]]] = {i: [] for i in range(strings)}
    placed: List[Tuple[Event, float, float, float]] = []
    for ev in system.events:
        if not 0 <= ev.string < strings:
            continue
        text = ev.text
        w = st.measure(text, style.size, style.font)
        cx = col_x(ev.col + len(text) / 2.0)
        cy = y0 + ev.string * style.string_gap
        pad = style.size * GAP_PAD
        gaps[ev.string].append((cx - w / 2 - pad, cx + w / 2 + pad))
        placed.append((ev, cx, cy, w))

    # Pass two: the strings, broken around them.
    for i in range(strings):
        y = y0 + i * style.string_gap
        g.extend(geom.gapped_line(x0, x0 + width, y, gaps[i]))

    # Bar lines at both ends, so a system reads as a block.
    bottom = y0 + style.height(strings)
    g.add(geom.line(x0, y0, x0, bottom))
    g.add(geom.line(x0 + width, y0, x0 + width, bottom))

    for ev, cx, cy, _w in placed:
        g.extend(st.text(ev.text, cx, cy, style.size, font=style.font,
                         anchor="middle", baseline="middle"))

    if style.techniques:
        g.extend(_techniques(system, placed, style, strings, y0))

    for ann in system.annotations:
        g.extend(st.text(ann.text, col_x(ann.col),
                         y0 - style.size * 1.1, style.annotation_size,
                         font=style.font, anchor="start"))

    return g.done()


def _techniques(system: System, placed, style: StaffStyle, strings: int,
                y0: float) -> List[Polyline]:
    """Slurs, slides, bends and vibrato, drawn between the notes they join."""
    out: List[Polyline] = []
    by_string: Dict[int, List[Tuple]] = {}
    for ev, cx, cy, w in placed:
        by_string.setdefault(ev.string, []).append((ev, cx, cy, w))

    for row in by_string.values():
        row.sort(key=lambda t: t[1])
        for k in range(1, len(row)):
            ev, cx, cy, w = row[k]
            prev, px, py, pw = row[k - 1]
            if not ev.tech:
                continue
            left = px + pw / 2 + style.size * 0.2
            right = cx - w / 2 - style.size * 0.2
            if right <= left:
                continue
            if ev.tech in SLUR_TECHS:
                # A slur is a shallow arc over the two notes. Its height has to
                # be fixed rather than half its width: column spacing is scaled
                # to fill the page, so a semicircle over two widely spaced notes
                # would arc clean off the top of the drawing area.
                mid = (left + right) / 2.0
                base = cy - style.size * 0.55
                rise = style.size * 0.5
                steps = 12
                out.append([(left + (right - left) * (k / steps),
                             base - rise * math.sin(math.pi * k / steps))
                            for k in range(steps + 1)])
                out.extend(st.text(ev.tech, mid,
                                   base - rise - style.size * 0.3,
                                   style.size * 0.62, font=style.font,
                                   anchor="middle", baseline="middle"))
            elif ev.tech in SLIDE_TECHS:
                rise = style.size * 0.34
                if ev.tech == "\\":
                    out.append(geom.line(left, cy - rise, right, cy + rise))
                else:
                    out.append(geom.line(left, cy + rise, right, cy - rise))

    # Bends and vibrato belong to a single note, not a pair.
    for ev, cx, cy, w in placed:
        if ev.tech == "b":
            top = cy - style.size * 1.15
            out.append([(cx, cy - style.size * 0.5), (cx, top)])
            out.append([(cx - style.size * 0.16, top + style.size * 0.2),
                        (cx, top), (cx + style.size * 0.16, top + style.size * 0.2)])
        elif ev.tech == "~":
            out.append(_wave(cx + w / 2 + style.size * 0.2, cy,
                             style.size * 0.9, style.size * 0.16))
    return out


def _wave(x: float, y: float, length: float, amp: float) -> Polyline:
    steps = 16
    return [(x + length * i / steps,
             y + amp * math.sin(2 * math.pi * 2 * i / steps))
            for i in range(steps + 1)]
