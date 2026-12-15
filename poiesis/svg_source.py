"""Turn an SVG into plottable geometry.

svgelements does the hard parts - viewBox, nested transforms, unit conversion,
CSS presentation attributes - and hands back shapes already in absolute user
space. We flatten those to polylines, because a four-corner map is bilinear and
would bend curves wrongly if they survived as curves.

Output is polylines in inches, y increasing downward, matching the text source.
"""
from __future__ import annotations

import io
import re
from dataclasses import dataclass
from typing import List, Optional, Sequence, Tuple

from svgelements import (
    SVG, Arc, Close, CubicBezier, Line, Move, Path, Polygon, Polyline as SvgPolyline,
    QuadraticBezier, Shape,
)

from .geometry import Polyline, bbox, bbox_size, dedupe, flatten_cubic, flatten_quadratic, sample_curve

# svgelements normalises to CSS pixels at 96 per inch when given a ppi.
PPI = 96.0

# Flatness tolerance in inches. 0.002 in matches the AxiDraw's own default
# curve tolerance, so we are not the limiting factor on smoothness.
DEFAULT_TOLERANCE_IN = 0.002


@dataclass
class SvgDrawing:
    polylines: List[Polyline]
    width_in: float          # the ink's own bounding box
    height_in: float
    path_count: int
    skipped: int = 0         # shapes we could not turn into strokes
    # The page the artwork was drawn on, which is not the same thing as the ink.
    # Two files exported from one artboard share a page even when their ink does
    # not overlap at all, so this is what says whether merging them by their own
    # coordinates means anything.
    page_in: Tuple[float, float] = (0.0, 0.0)
    # True when the file's own width/height/viewBox were unusable and we fell
    # back to reading its coordinates as plain user units.
    viewport_ignored: bool = False


_ROOT_TAG = re.compile(r"<svg\b[^>]*>", re.IGNORECASE | re.DOTALL)
_VIEWPORT_ATTR = re.compile(
    r"\s+(?:width|height|viewBox)\s*=\s*(\"[^\"]*\"|'[^']*')", re.IGNORECASE)


def _length(raw: Optional[str]) -> Optional[float]:
    """The number in an SVG length, ignoring its unit. None if there isn't one."""
    if raw is None:
        return None
    m = re.match(r"\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)", raw)
    return float(m.group(1)) if m else None


def _viewport_is_usable(root: str) -> bool:
    """Whether the root tag's width/height/viewBox describe a real viewport.

    Some exporters write a bounding box backwards - a negative width and a
    viewBox holding `minx miny maxx maxy` instead of `minx miny width height`.
    The SVG spec calls a non-positive width, height or viewBox extent an error,
    and svgelements dutifully turns it into a negative or near-zero scale, so
    every such file lands at its own arbitrary size. Catching it here is what
    lets four quadrants of one artboard still line up.
    """
    for name in ("width", "height"):
        m = re.search(rf"\b{name}\s*=\s*[\"']([^\"']*)[\"']", root, re.IGNORECASE)
        if m is not None:
            v = _length(m.group(1))
            if v is not None and v <= 0:
                return False
    m = re.search(r"\bviewBox\s*=\s*[\"']([^\"']*)[\"']", root, re.IGNORECASE)
    if m is not None:
        nums = [_length(t) for t in re.split(r"[\s,]+", m.group(1).strip()) if t]
        if len(nums) == 4 and None not in nums:
            if nums[2] <= 0 or nums[3] <= 0:
                return False
    return True


def _read(source) -> Optional[str]:
    """The SVG's text, for a path or a file-like object. None if unreadable."""
    try:
        if hasattr(source, "read"):
            data = source.read()
            if hasattr(source, "seek"):
                source.seek(0)
        else:
            with open(source, "rb") as fh:
                data = fh.read()
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    if isinstance(data, bytes):
        try:
            data = data.decode("utf-8", "replace")
        except (UnicodeDecodeError, AttributeError):
            return None
    return data if isinstance(data, str) else None


def _segment_points(seg, tol_px: float, start: Tuple[float, float]) -> Polyline:
    """Points contributed by one path segment, excluding its start point."""
    if isinstance(seg, Line) or isinstance(seg, Close):
        return [(seg.end.x, seg.end.y)]
    if isinstance(seg, CubicBezier):
        return flatten_cubic(
            start, (seg.control1.x, seg.control1.y), (seg.control2.x, seg.control2.y),
            (seg.end.x, seg.end.y), tol_px,
        )
    if isinstance(seg, QuadraticBezier):
        return flatten_quadratic(start, (seg.control.x, seg.control.y), (seg.end.x, seg.end.y), tol_px)
    if isinstance(seg, Arc):
        pts = sample_curve(lambda t: (seg.point(t).x, seg.point(t).y), tol_px, max_depth=12)
        return pts[1:]
    # Anything else that is still drawable: sample it parametrically.
    if hasattr(seg, "point"):
        pts = sample_curve(lambda t: (seg.point(t).x, seg.point(t).y), tol_px, max_depth=10)
        return pts[1:]
    return []


def _path_to_polylines(path: Path, tol_px: float) -> List[Polyline]:
    out: List[Polyline] = []
    current: Polyline = []
    for seg in path:
        if isinstance(seg, Move):
            if len(current) >= 2:
                out.append(current)
            current = [(seg.end.x, seg.end.y)]
            continue
        if not current:
            if seg.start is None:
                continue
            current = [(seg.start.x, seg.start.y)]
        current.extend(_segment_points(seg, tol_px, current[-1]))
    if len(current) >= 2:
        out.append(current)
    return out


def parse(source, tolerance_in: float = DEFAULT_TOLERANCE_IN) -> SvgDrawing:
    """Parse an SVG file path or file-like object into polylines in inches.

    Every stroke in the document is plotted, regardless of colour or stroke
    width - a plotter has one pen. Fills are traced as outlines, not filled.
    """
    text = _read(source)
    viewport_ignored = False
    if text is not None:
        root = _ROOT_TAG.search(text)
        if root is not None and not _viewport_is_usable(root.group(0)):
            text = (text[:root.start()]
                    + _VIEWPORT_ATTR.sub("", root.group(0))
                    + text[root.end():])
            viewport_ignored = True
    svg = SVG.parse(io.StringIO(text) if text is not None else source,
                    ppi=PPI, reify=True)
    tol_px = max(1e-6, tolerance_in * PPI)
    try:
        page = (float(svg.width) / PPI, float(svg.height) / PPI)
    except (TypeError, ValueError, AttributeError):
        page = (0.0, 0.0)
    if page[0] <= 0 or page[1] <= 0:
        page = (0.0, 0.0)

    polylines: List[Polyline] = []
    skipped = 0
    for element in svg.elements():
        if not isinstance(element, Shape):
            continue
        # A shape with neither stroke nor fill is invisible; a plotter should
        # not draw it either.
        try:
            if element.values.get("visibility") == "hidden":
                continue
            if getattr(element, "display", None) == "none":
                continue
        except (AttributeError, KeyError):
            pass
        try:
            path = Path(element) if not isinstance(element, Path) else element
            segs = _path_to_polylines(path, tol_px)
            if not segs:
                skipped += 1
            polylines.extend(segs)
        except (ValueError, TypeError, ZeroDivisionError, AttributeError):
            skipped += 1

    # px -> inches
    polylines = [[(x / PPI, y / PPI) for x, y in pl] for pl in polylines]
    polylines = dedupe(polylines, tol=1e-7)

    box = bbox(polylines)
    if box is None:
        return SvgDrawing([], 0.0, 0.0, 0, skipped, page, viewport_ignored)
    w, h = bbox_size(box)
    return SvgDrawing(polylines, w, h, len(polylines), skipped, page,
                      viewport_ignored)
