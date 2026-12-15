"""Flow a tab document down a page.

A system is as wide as its source columns make it, which is almost never the
width of the paper. So each one is scaled to fit the column width available and
stacked, and when the page runs out the rest is reported rather than crammed -
the generator turns that into a `start_system` knob so a long piece becomes
several sheets instead of one unreadable one.
"""
from __future__ import annotations

from typing import List, Optional, Sequence, Tuple

from . import geom
from . import stroke_text as st
from .tabstaff import StaffStyle, draw_system, system_width
from .tabdoc import TabDoc

Polyline = geom.Polyline


def _fitted_size(text: str, width: float, size: float, font: str) -> float:
    """Shrink `size` until `text` fits `width`.

    A scraped title can be far longer than the paper is wide, and a heading that
    silently runs off the sheet would be plotted as a line into the clamp. Type
    is measured before it is drawn, so this costs nothing.
    """
    if not text or width <= 0:
        return size
    measured = st.measure(text, size, font)
    if measured <= width or measured <= 0:
        return size
    return size * width / measured


class Page:
    """What a flow produced, and what it could not fit."""

    def __init__(self, polys: List[Polyline], drawn: int, first: int,
                 total: int, height: float):
        self.polys = polys
        self.drawn = drawn
        self.first = first
        self.total = total
        self.height = height

    @property
    def overflowed(self) -> bool:
        return self.first + self.drawn < self.total

    @property
    def next_system(self) -> int:
        return self.first + self.drawn


def flow(doc: TabDoc, width: float, height: float, style: StaffStyle,
         system_gap: float = 0.28, title: bool = True,
         title_size: float = 0.16, start: int = 0,
         max_systems: int = 0) -> Page:
    """Lay systems down the page from `start` until the page is full."""
    g = geom.Group()
    y = 0.0

    if title and doc.label():
        size = _fitted_size(doc.label(), width, title_size, style.font)
        g.extend(st.text(doc.label(), 0.0, y + size, size,
                         font=style.font, anchor="start"))
        y += size * 1.5
        meta = " ".join(doc.tuning)
        if doc.capo:
            meta += f"  capo {doc.capo}"
        meta_size = _fitted_size(meta, width, title_size * 0.5, style.font)
        g.extend(st.text(meta, 0.0, y + meta_size, meta_size,
                         font=style.font, anchor="start"))
        y += meta_size * 1.6

    staff_h = style.height(doc.strings)
    # Room above a system for chord symbols - and, when techniques are on, for
    # the slurs and bend arrows that are drawn above the top string. Reserving
    # only the annotation height puts those marks off the top of the area.
    # A chord symbol sits on its own baseline above the staff and grows upward
    # from it, so the room it needs is the offset plus its own height.
    head = style.size * 1.1 + style.annotation_size
    if style.techniques:
        head = max(head, style.size * 2.0)
    drawn = 0
    total = len(doc.systems)
    limit = total if max_systems <= 0 else min(total, start + max_systems)

    for index in range(max(0, start), limit):
        system = doc.systems[index]
        block = head + staff_h
        if y + block > height and drawn:
            break
        # Scale this system's columns so it spans the full width.
        cols = max(1, system.width)
        col_width = width / cols
        g.extend(draw_system(doc, system, style, col_width, 0.0, y + head))
        if system.label:
            g.extend(st.text(system.label, 0.0, y + head * 0.35,
                             style.annotation_size * 0.85, font=style.font,
                             anchor="start"))
        y += block + system_gap
        drawn += 1

    return Page(g.done(), drawn, max(0, start), total, y)


def fit_style(doc: TabDoc, width: float, height: float, style: StaffStyle,
              system_gap: float, title: bool, title_size: float) -> StaffStyle:
    """Shrink the staff until the whole piece fits, if it nearly does.

    Only ever makes text smaller, never larger: a tab that comfortably fits is
    left at the size that was asked for.
    """
    trial = style
    for _ in range(12):
        page = flow(doc, width, height, trial, system_gap, title, title_size)
        if not page.overflowed:
            return trial
        trial = StaffStyle(trial.string_gap * 0.92, trial.size * 0.92,
                           trial.font, trial.techniques,
                           trial.annotation_size * 0.92)
    return trial
