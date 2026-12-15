"""Polyline primitives, in whatever unit the caller is working in.

Poiesis speaks exactly one language for geometry: a list of polylines, each a
list of (x, y) pairs, y increasing downward. Curves do not survive - the app maps
drawings through a bilinear quad, so anything curved has to arrive already
flattened into short segments. Everything here returns that, and nothing here
imports anything.
"""
from __future__ import annotations

import math
from typing import Iterable, List, Optional, Sequence, Tuple

Point = Tuple[float, float]
Polyline = List[Point]

# How finely a circle is cut up. A pen nib hides more than this ever shows.
CIRCLE_STEPS = 48


def line(x0: float, y0: float, x1: float, y1: float) -> Polyline:
    return [(x0, y0), (x1, y1)]


def polyline(points: Iterable[Point]) -> Polyline:
    return [(float(x), float(y)) for x, y in points]


def rect(x: float, y: float, w: float, h: float) -> Polyline:
    return [(x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y)]


def circle(cx: float, cy: float, r: float, steps: int = CIRCLE_STEPS) -> Polyline:
    if r <= 0:
        return []
    steps = max(8, steps)
    pts = [(cx + r * math.cos(2 * math.pi * i / steps),
            cy + r * math.sin(2 * math.pi * i / steps)) for i in range(steps)]
    pts.append(pts[0])
    return pts


def arc(cx: float, cy: float, r: float, a0: float, a1: float,
        steps: int = 0) -> Polyline:
    """An arc from `a0` to `a1`, in radians, y down."""
    if r <= 0:
        return []
    span = abs(a1 - a0)
    steps = steps or max(4, int(CIRCLE_STEPS * span / (2 * math.pi)) + 2)
    return [(cx + r * math.cos(a0 + (a1 - a0) * i / steps),
             cy + r * math.sin(a0 + (a1 - a0) * i / steps))
            for i in range(steps + 1)]


def disc(cx: float, cy: float, r: float, pitch: float) -> List[Polyline]:
    """A filled dot, drawn the way a pen fills: a spiral in to the middle.

    A pen cannot flood an area, so "filled" has to be a path. One spiral beats
    concentric rings because it is a single stroke - no pen lifts, no seam.
    """
    if r <= 0 or pitch <= 0:
        return []
    turns = max(1.0, r / pitch)
    steps = max(24, int(CIRCLE_STEPS * turns))
    pts = []
    for i in range(steps + 1):
        t = i / steps
        a = t * turns * 2 * math.pi
        pts.append((cx + r * (1 - t) * math.cos(a), cy + r * (1 - t) * math.sin(a)))
    return [pts]


def translate(polys: Sequence[Polyline], dx: float, dy: float) -> List[Polyline]:
    return [[(x + dx, y + dy) for x, y in p] for p in polys]


def scale(polys: Sequence[Polyline], sx: float,
          sy: Optional[float] = None) -> List[Polyline]:
    sy = sx if sy is None else sy
    return [[(x * sx, y * sy) for x, y in p] for p in polys]


def rotate(polys: Sequence[Polyline], radians: float,
           cx: float = 0.0, cy: float = 0.0) -> List[Polyline]:
    c, s = math.cos(radians), math.sin(radians)
    return [[((x - cx) * c - (y - cy) * s + cx,
              (x - cx) * s + (y - cy) * c + cy) for x, y in p] for p in polys]


def bbox(polys: Sequence[Polyline]) -> Tuple[float, float, float, float]:
    pts = [pt for p in polys for pt in p]
    if not pts:
        return (0.0, 0.0, 0.0, 0.0)
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def gapped_line(x0: float, x: float, y: float,
                gaps: Sequence[Tuple[float, float]]) -> List[Polyline]:
    """A horizontal line from `x0` to `x`, broken wherever a gap says so.

    This is what keeps a tab legible: the fret number sits in a hole in the
    string rather than on top of it, so the digit reads and the line still
    carries the eye across.
    """
    spans = sorted((max(x0, a), min(x, b)) for a, b in gaps if b > x0 and a < x)
    out: List[Polyline] = []
    cursor = x0
    for a, b in spans:
        if a > cursor:
            out.append([(cursor, y), (a, y)])
        cursor = max(cursor, b)
    if cursor < x:
        out.append([(cursor, y), (x, y)])
    return out


class Group:
    """Somewhere to put polylines while a drawing is being built."""

    def __init__(self) -> None:
        self.polys: List[Polyline] = []

    def add(self, *polys) -> "Group":
        for p in polys:
            if p is None:
                continue
            if p and isinstance(p[0], (int, float)):
                raise TypeError("add() takes polylines, not a bare point")
            for poly in ([p] if p and isinstance(p[0], tuple) else p):
                if poly and len(poly) >= 2:
                    self.polys.append([(float(x), float(y)) for x, y in poly])
        return self

    def extend(self, polys: Iterable[Polyline]) -> "Group":
        return self.add(list(polys))

    def __len__(self) -> int:
        return len(self.polys)

    def done(self) -> List[Polyline]:
        return self.polys
