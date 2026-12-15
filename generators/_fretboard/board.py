"""Fretboard geometry: where the strings, frets, inlays and dots go.

A port of the layout in the fretboard app's `static/js/fretboard.js`, with two
deliberate departures forced by the medium.

**Normalised equal temperament.** Fret spacing follows `1 - 2**(-f/12)`, divided
by the same ratio at the last fret, so the board fills exactly the width it is
given however many frets it shows. That is the app's own `getFretPosition`, and
it is what an `area-local` generator wants: the drawing area sets the width.

**Style, not colour.** The app colours a dot by its interval - black root, dark
third, light everything else. A pen has one colour, so the same distinction is
carried by outlines instead: a square for a root, a double ring for a third, a
plain ring otherwise. Keeping the interiors clear leaves note labels readable.
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

from . import geom
from . import stroke_text as st

Polyline = geom.Polyline

# Where the dots in the neck go. Straight from the app.
INLAY_FRETS = (3, 5, 7, 9, 15, 17, 19, 21)
DOUBLE_INLAY_FRETS = (12, 24)

# The app's pixel constants as ratios of string spacing (35px), so they scale to
# whatever inch size the drawing area turns out to be.
MARKER_RATIO = 15 / 35.0
INLAY_RATIO = 5 / 35.0

# How an interval is shown, now that colour is not available.
ROOT_INTERVALS = ("1",)
THIRD_INTERVALS = ("3", "b3")


def fret_x(f: float, total_frets: int, length: float) -> float:
    """Distance from the nut to fret `f`, scaled to fill `length`.

    The division by the ratio at `total_frets` is what makes the last fret land
    exactly on the far edge instead of somewhere short of it.
    """
    if f <= 0:
        return 0.0
    span = 1 - 2 ** (-total_frets / 12.0)
    if span <= 0:
        return 0.0
    return length * (1 - 2 ** (-f / 12.0)) / span


class Fretboard:
    """A neck drawn into a box, with somewhere to put a dot on every fret."""

    def __init__(self, width: float, height: float, strings: int = 6,
                 frets: int = 15, first_fret: int = 0,
                 equal_temperament: bool = True):
        self.width = float(width)
        self.height = float(height)
        self.strings = int(strings)
        self.frets = int(frets)
        self.first_fret = int(first_fret)
        self.equal_temperament = bool(equal_temperament)

    # --- geometry ---------------------------------------------------------

    @property
    def string_gap(self) -> float:
        return self.height / max(1, self.strings - 1)

    def string_y(self, index: int) -> float:
        """`index` counts from the top of the drawing, 0 upward."""
        return index * self.string_gap

    def fret_x(self, f: int) -> float:
        """`f` is an absolute fret number; `first_fret` shifts the window."""
        local = f - self.first_fret
        if not self.equal_temperament:
            return self.width * local / max(1, self.frets)
        return fret_x(local, self.frets, self.width)

    def slot_x(self, f: int) -> float:
        """The middle of a fret's slot - where a finger, and so a dot, goes."""
        if f <= self.first_fret:
            return self.fret_x(self.first_fret) - self.string_gap * 0.45
        return (self.fret_x(f - 1) + self.fret_x(f)) / 2.0

    # --- drawing ----------------------------------------------------------

    def draw(self, nut: bool = True, numbers: bool = False,
             number_size: float = 0.0) -> List[Polyline]:
        g = geom.Group()
        for i in range(self.strings):
            y = self.string_y(i)
            g.add(geom.line(0.0, y, self.width, y))
        for f in range(self.first_fret, self.first_fret + self.frets + 1):
            x = self.fret_x(f)
            g.add(geom.line(x, 0.0, x, self.height))
        if nut and self.first_fret == 0:
            # The nut reads as a thicker line; a pen draws thick by drawing twice.
            off = self.string_gap * 0.06
            g.add(geom.line(-off, 0.0, -off, self.height))
        g.extend(self.inlays())
        if numbers:
            g.extend(self.fret_numbers(number_size or self.string_gap * 0.55))
        return g.done()

    def inlays(self) -> List[Polyline]:
        r = self.string_gap * INLAY_RATIO
        mid = self.height / 2.0
        out: List[Polyline] = []
        for f in range(self.first_fret + 1, self.first_fret + self.frets + 1):
            n = f if f <= 24 else f - 24
            x = self.slot_x(f)
            if n in DOUBLE_INLAY_FRETS:
                out.append(geom.circle(x, mid - self.string_gap, r))
                out.append(geom.circle(x, mid + self.string_gap, r))
            elif n in INLAY_FRETS:
                out.append(geom.circle(x, mid, r))
        return out

    def fret_numbers(self, size: float, font: str = st.DEFAULT_FONT
                     ) -> List[Polyline]:
        out: List[Polyline] = []
        y = self.height + size * 1.6
        for f in range(self.first_fret + 1, self.first_fret + self.frets + 1):
            n = f if f <= 24 else f - 24
            if n in INLAY_FRETS or n in DOUBLE_INLAY_FRETS or f == self.first_fret + 1:
                out.extend(st.text(str(f), self.slot_x(f), y, size, font=font,
                                   anchor="middle"))
        return out

    def marker(self, string: int, fret: int, style: str = "ring",
               label: str = "", label_size: float = 0.0,
               font: str = st.DEFAULT_FONT) -> List[Polyline]:
        """A dot on one string at one fret.

        `style` is `fill`, `double`, `ring` or `square` - the stand-ins for the
        app's black / dark / light / open-string colouring.
        """
        x = self.slot_x(fret)
        y = self.string_y(string)
        r = self.string_gap * MARKER_RATIO
        out: List[Polyline] = []
        if style == "fill":
            out.append(geom.circle(x, y, r))
            out.extend(geom.disc(x, y, r * 0.82, r * 0.22))
        elif style == "double":
            out.append(geom.circle(x, y, r))
            out.append(geom.circle(x, y, r * 0.62))
        elif style == "square":
            out.append(geom.rect(x - r, y - r, 2 * r, 2 * r))
        else:
            out.append(geom.circle(x, y, r))
        if label:
            size = label_size or r * 1.1
            out.extend(st.text(label, x, y, size, font=font,
                               anchor="middle", baseline="middle"))
        return out

    def style_for(self, interval: Optional[str]) -> str:
        """The app's interval-to-colour rule, restated as shape."""
        if interval in ROOT_INTERVALS:
            return "square"
        if interval in THIRD_INTERVALS:
            return "double"
        return "ring"
