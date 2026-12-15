"""Geometry primitives.

Everything in Poiesis funnels through one representation: a list of polylines.
A polyline is a list of (x, y) points; a drawing is a list of polylines. Units
are whatever the source is in until `placement.fit` maps them into plotter
inches.
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

Point = Tuple[float, float]
Polyline = List[Point]
BBox = Tuple[float, float, float, float]  # minx, miny, maxx, maxy


class EffectPointLimit(ValueError):
    """An effect exceeded its bounded pen-path output budget."""


def bbox(polylines: Sequence[Polyline]) -> Optional[BBox]:
    """Bounding box of every point, or None if there is no geometry."""
    xs: List[float] = []
    ys: List[float] = []
    for pl in polylines:
        for x, y in pl:
            xs.append(x)
            ys.append(y)
    if not xs:
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def bbox_size(box: BBox) -> Tuple[float, float]:
    minx, miny, maxx, maxy = box
    return (maxx - minx, maxy - miny)


def translate(polylines: Sequence[Polyline], dx: float, dy: float) -> List[Polyline]:
    return [[(x + dx, y + dy) for x, y in pl] for pl in polylines]


def scale(polylines: Sequence[Polyline], sx: float, sy: Optional[float] = None) -> List[Polyline]:
    if sy is None:
        sy = sx
    return [[(x * sx, y * sy) for x, y in pl] for pl in polylines]


def rotate(polylines: Sequence[Polyline], degrees: float) -> List[Polyline]:
    """Rotate about the origin by any angle.

    Source y runs down, so a positive angle turns the drawing clockwise on the
    paper. The caller re-bboxes afterwards, so where the result lands relative
    to the origin does not matter - only its shape and extent do.
    """
    a = math.radians(degrees % 360.0)
    if a == 0.0:
        return [list(pl) for pl in polylines]
    c, s = math.cos(a), math.sin(a)
    return [[(x * c - y * s, x * s + y * c) for x, y in pl] for pl in polylines]


def rotated_extent(w: float, h: float, degrees: float) -> Tuple[float, float]:
    """Bounding box of a w x h box turned by `degrees`. What a fit sees."""
    a = math.radians(degrees % 360.0)
    c, s = abs(math.cos(a)), abs(math.sin(a))
    return (w * c + h * s, w * s + h * c)


def dedupe(polylines: Sequence[Polyline], tol: float = 1e-9) -> List[Polyline]:
    """Drop consecutive duplicate points and any polyline left with < 2 points."""
    out: List[Polyline] = []
    for pl in polylines:
        clean: Polyline = []
        for pt in pl:
            if not clean or math.dist(clean[-1], pt) > tol:
                clean.append(pt)
        if len(clean) >= 2:
            out.append(clean)
    return out


def polyline_length(pl: Polyline) -> float:
    return sum(math.dist(pl[i], pl[i + 1]) for i in range(len(pl) - 1))


def total_length(polylines: Sequence[Polyline]) -> float:
    return sum(polyline_length(pl) for pl in polylines)


# --- curve flattening -------------------------------------------------------
#
# A four-corner map is bilinear, not affine, so curves have to become polylines
# *before* mapping or they would bend wrongly. We subdivide adaptively against a
# flatness tolerance expressed in source units.


def _point_line_distance(p: Point, a: Point, b: Point) -> float:
    dx, dy = b[0] - a[0], b[1] - a[1]
    denom = math.hypot(dx, dy)
    if denom < 1e-12:
        return math.dist(p, a)
    return abs(dy * (p[0] - a[0]) - dx * (p[1] - a[1])) / denom


def flatten_cubic(
    p0: Point, p1: Point, p2: Point, p3: Point, tol: float, depth: int = 0
) -> Polyline:
    """Adaptively flatten a cubic Bezier. Returns points excluding p0."""
    if depth >= 16:
        return [p3]
    # Flat enough when both control points lie within tol of the chord.
    d1 = _point_line_distance(p1, p0, p3)
    d2 = _point_line_distance(p2, p0, p3)
    if max(d1, d2) <= tol:
        return [p3]

    def mid(a: Point, b: Point) -> Point:
        return ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)

    p01, p12, p23 = mid(p0, p1), mid(p1, p2), mid(p2, p3)
    p012, p123 = mid(p01, p12), mid(p12, p23)
    p0123 = mid(p012, p123)
    return flatten_cubic(p0, p01, p012, p0123, tol, depth + 1) + flatten_cubic(
        p0123, p123, p23, p3, tol, depth + 1
    )


def flatten_quadratic(p0: Point, p1: Point, p2: Point, tol: float) -> Polyline:
    """Flatten a quadratic Bezier by elevating it to a cubic."""
    c1 = (p0[0] + 2.0 / 3.0 * (p1[0] - p0[0]), p0[1] + 2.0 / 3.0 * (p1[1] - p0[1]))
    c2 = (p2[0] + 2.0 / 3.0 * (p1[0] - p2[0]), p2[1] + 2.0 / 3.0 * (p1[1] - p2[1]))
    return flatten_cubic(p0, c1, c2, p2, tol)


def sample_curve(fn, tol: float, max_depth: int = 10) -> Polyline:
    """Flatten an arbitrary parametric curve fn(t) over t in [0, 1].

    Used for SVG arcs and anything svgelements hands us that is not a Bezier.
    Subdivides where the midpoint strays further than tol from the chord.
    """
    def rec(t0: float, t1: float, p0: Point, p1: Point, depth: int) -> Polyline:
        tm = (t0 + t1) / 2
        pm = fn(tm)
        if depth >= max_depth or _point_line_distance(pm, p0, p1) <= tol:
            return [p1]
        return rec(t0, tm, p0, pm, depth + 1) + rec(tm, t1, pm, p1, depth + 1)

    start, end = fn(0.0), fn(1.0)
    return [start] + rec(0.0, 1.0, start, end, 0)


# --- quad maps --------------------------------------------------------------
#
# A crop quad frames a region of the *source*, in the source's own space, the
# way a drawing area's corners frame a region of the paper. `map_quad_uv`
# goes from the unit square into a quad; these go back the other way, and cut
# geometry down to what the quad actually encloses.
#
# Everything here assumes a convex, non-crossing quad - `quad_is_convex` is the
# gate, and the API refuses anything that fails it. Corner order is TL TR BR BL,
# matching `Corners.as_tuple()`.

Quad = Tuple[Point, Point, Point, Point]


def _cross(a: Point, b: Point) -> float:
    return a[0] * b[1] - a[1] * b[0]


def _lerp(a: Point, b: Point, t: float) -> Point:
    return (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))


def quad_signed_area(quad: Quad) -> float:
    """Twice the signed area. Positive when TL TR BR BL wind with y running down."""
    return sum(_cross(quad[i], quad[(i + 1) % 4]) for i in range(4))


def quad_is_convex(quad: Quad, tol: float = 1e-9) -> bool:
    """True when the four corners make a convex quadrilateral with real area.

    Every turn has to go the same way. A folded quad (two edges crossing) turns
    both ways, and a flattened one has a corner that does not turn at all -
    both break the clip and make the inverse map two-valued, so both are out.
    """
    per = sum(math.dist(quad[i], quad[(i + 1) % 4]) for i in range(4))
    if per <= 0:
        return False
    eps = tol * per * per
    turns = []
    for i in range(4):
        a, b, c = quad[i], quad[(i + 1) % 4], quad[(i + 2) % 4]
        z = _cross((b[0] - a[0], b[1] - a[1]), (c[0] - b[0], c[1] - b[1]))
        if abs(z) <= eps:
            return False
        turns.append(z > 0)
    return all(turns) or not any(turns)


def invert_quad(quad: Quad, p: Point) -> Optional[Point]:
    """The (u, v) whose bilinear image in `quad` is `p`. Inverse of map_uv.

    Writing the forward map as P = A + u*e1 + v*e2 + uv*e3 and crossing out u
    leaves a quadratic in v; u then follows by projection. Of the two roots we
    keep the one landing closest to the unit square, which is what makes the
    answer single-valued for points outside the quad as well as inside.
    """
    tl, tr, br, bl = quad
    e1 = (tr[0] - tl[0], tr[1] - tl[1])
    e2 = (bl[0] - tl[0], bl[1] - tl[1])
    e3 = (tl[0] - tr[0] + br[0] - bl[0], tl[1] - tr[1] + br[1] - bl[1])
    q = (p[0] - tl[0], p[1] - tl[1])

    a = -_cross(e2, e3)
    b = _cross(q, e3) - _cross(e2, e1)
    c = _cross(q, e1)

    # The stable form: one root from each factorisation, so neither is the
    # cancelling one. It also collapses to the linear root on its own when the
    # quad is a parallelogram (e3 = 0, so a = 0) - no special case needed.
    disc = b * b - 4 * a * c
    root = math.sqrt(disc) if disc > 0 else 0.0
    w = -0.5 * (b + math.copysign(root, b if b else 1.0))
    candidates = []
    if a:
        candidates.append(w / a)
    if w:
        candidates.append(c / w)

    best: Optional[Tuple[float, Point]] = None
    for v in candidates:
        den = (e1[0] + v * e3[0], e1[1] + v * e3[1])
        n2 = den[0] * den[0] + den[1] * den[1]
        if n2 <= 1e-24:
            continue
        num = (q[0] - v * e2[0], q[1] - v * e2[1])
        u = (num[0] * den[0] + num[1] * den[1]) / n2
        # How far outside the unit square this root lands. For a convex quad
        # exactly one root scores zero for a point inside; for a point just
        # outside, this still picks the near branch rather than the far one.
        score = math.hypot(max(0.0, -u, u - 1.0), max(0.0, -v, v - 1.0))
        if best is None or score < best[0]:
            best = (score, (u, v))
    return best[1] if best else None


def map_quad_uv(quad: Quad, u: float, v: float) -> Point:
    """Bilinear interpolation of (u, v) in the unit square into the quad.

    This is the map everything is placed through: a drawing area maps the unit
    square onto the paper with it, and a nested area maps its own corners
    through its parent's with it too.
    """
    tl, tr, br, bl = quad
    a, b = (1 - u) * (1 - v), u * (1 - v)
    c, d = u * v, (1 - u) * v
    return (
        a * tl[0] + b * tr[0] + c * br[0] + d * bl[0],
        a * tl[1] + b * tr[1] + c * br[1] + d * bl[1],
    )


def quad_mean_extent(quad: Quad) -> Tuple[float, float]:
    """The quad's width and height, as the mean of each pair of opposite edges.

    A tilted rectangle reports its true side lengths this way, not the larger
    diagonal box it happens to occupy.
    """
    tl, tr, br, bl = quad
    w = (math.dist(tl, tr) + math.dist(bl, br)) / 2
    h = (math.dist(tl, bl) + math.dist(tr, br)) / 2
    return (w, h)


def quad_skew(quad: Quad) -> Dict[str, float]:
    """How far a quad departs from a rectangle.

    Reported two ways: opposite edges that disagree in length, and interior
    angles that are not square. Both matter because either one shears whatever
    is mapped into the quad, and neither is visible from the aspect ratio alone.
    """
    tl, tr, br, bl = quad
    top, bottom = math.dist(tl, tr), math.dist(bl, br)
    left, right = math.dist(tl, bl), math.dist(tr, br)
    edge_pct = 0.0
    if top + bottom > 0:
        edge_pct = max(edge_pct, abs(top - bottom) / ((top + bottom) / 2) * 100)
    if left + right > 0:
        edge_pct = max(edge_pct, abs(left - right) / ((left + right) / 2) * 100)

    def angle_at(p: Point, a: Point, b: Point) -> float:
        v1 = (a[0] - p[0], a[1] - p[1])
        v2 = (b[0] - p[0], b[1] - p[1])
        n1, n2 = math.hypot(*v1), math.hypot(*v2)
        if n1 < 1e-12 or n2 < 1e-12:
            return 90.0
        cos = max(-1.0, min(1.0, (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2)))
        return math.degrees(math.acos(cos))

    angles = [
        angle_at(tl, tr, bl),
        angle_at(tr, br, tl),
        angle_at(br, bl, tr),
        angle_at(bl, tl, br),
    ]
    return {
        "edge_pct": edge_pct,
        "angle_dev_deg": max(abs(a - 90.0) for a in angles),
    }


def _clip_segment(p: Point, q: Point, planes, tol: float = 1e-12):
    """Cyrus-Beck: the part of segment p->q inside every half-plane.

    Returns (start, end, t0, t1) or None. t0 > 0 means the segment entered
    part-way along; t1 < 1 means it left before reaching q.
    """
    d = (q[0] - p[0], q[1] - p[1])
    t0, t1 = 0.0, 1.0
    for nx, ny, c in planes:
        num = nx * p[0] + ny * p[1] + c        # inside where num + t*den >= 0
        den = nx * d[0] + ny * d[1]
        if abs(den) <= tol:
            if num < -tol:
                return None                    # parallel and outside
            continue
        t = -num / den
        if den > 0:
            if t > t0:
                t0 = t
        elif t < t1:
            t1 = t
        if t0 > t1:
            return None
    return (p if t0 == 0 else _lerp(p, q, t0),
            q if t1 == 1 else _lerp(p, q, t1), t0, t1)


def _clip_runs(line, planes, tol):
    """Yield separate pen-down runs. Touching a corner alone is not a stroke."""
    run = []
    for i in range(len(line) - 1):
        seg = _clip_segment(line[i], line[i + 1], planes, tol)
        if seg is None or seg[2] == seg[3]:
            if run:
                yield run
                run = []
            continue
        start, end, t0, t1 = seg
        if t0 > 0 and run:
            yield run
            run = []
        if not run:
            run.append(start)
        run.append(end)
        if t1 < 1:
            yield run
            run = []
    if run:
        yield run


def clip_to_quad(polylines: Sequence[Polyline], quad: Quad) -> List[Polyline]:
    """Cut open polylines against a convex quad, keeping what falls inside.

    Strokes are cut exactly on the boundary, and a polyline that leaves and
    comes back returns as several runs.
    """
    return clip_to_polygon(polylines, quad)


def clip_to_polygon(polylines, points):
    edges = list(zip(points, points[1:] + points[:1]))
    winding = sum(_cross(a,b) for a,b in edges)
    scale_ = max(1.0, sum(math.dist(a,b) for a,b in edges))
    planes = []
    for a,b in edges:
        if winding < 0:
            a,b = b,a
        # Inward normal for a positively wound quad, nudged out by a hair so a
        # point sitting exactly on an edge survives the cut.
        nx, ny = -(b[1] - a[1]), b[0] - a[0]
        planes.append((nx, ny, -(nx * a[0] + ny * a[1]) + 1e-9 * scale_))

    return dedupe([run for line in polylines for run in _clip_runs(line, planes, 1e-12)])


def clip_to_travel(polylines: Sequence[Polyline], travel: Tuple[float, float]):
    """Return reachable pen paths and the indices where a split stroke re-enters travel."""
    width, height = travel
    planes = [(1, 0, 0), (-1, 0, width), (0, 1, 0), (0, -1, height)]
    out = []
    reentries = set()
    for line in polylines:
        if len(line) < 2:
            continue
        if all(0 <= x <= width and 0 <= y <= height for x, y in line):
            out.append(line)  # includes intentional repeated-point pen dots
            continue
        for index, run in enumerate(_clip_runs(line, planes, 0)):
            if index:
                reentries.add(len(out))
            # An interpolated boundary intersection can miss by a few ulps.
            out.append([(min(width, max(0., x)), min(height, max(0., y))) for x, y in run])
    return out, reentries


def unwarp_quad(
    polylines: Sequence[Polyline], quad: Quad, size: Tuple[float, float],
    tol: float = 0.002,
) -> List[Polyline]:
    """De-keystone: map a quad onto an axis-aligned box of `size`.

    Every point goes through the inverse bilinear map and back out onto the
    rectangle, so the quad's corners become the rectangle's corners.

    The map is not affine, so a straight segment crossing a skewed quad really
    does bow - corner to corner in a strong keystone it departs by more than
    half an inch. Transforming only the vertices would miss all of that, so
    each segment is resampled with the same adaptive flattener the SVG importer
    uses for curves, against the same tolerance.
    """
    w, h = size

    def to_box(p: Point) -> Point:
        uv = invert_quad(quad, p)
        if uv is None:
            raise ValueError("cannot invert a degenerate quad")
        # Clipping leaves points exactly on the boundary; rounding can nudge
        # them a hair outside, and there is nothing out there to represent.
        u = min(1.0, max(0.0, uv[0]))
        v = min(1.0, max(0.0, uv[1]))
        return (u * w, v * h)

    out: List[Polyline] = []
    for pl in polylines:
        pts: Polyline = []
        for i in range(len(pl) - 1):
            a, b = pl[i], pl[i + 1]
            seg = sample_curve(lambda t, a=a, b=b: to_box(_lerp(a, b, t)), tol)
            pts.extend(seg if not pts else seg[1:])
        if len(pts) >= 2:
            out.append(pts)
    return dedupe(out, tol=1e-9)
