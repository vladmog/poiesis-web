"""Angled hatch fill, optionally held true to the paper rather than the area."""

NAME = "Hatch"
SPACE = "area-local"

PARAMS = [
    {"key": "angle", "type": "float", "label": "Angle", "default": 45.0,
     "min": -90.0, "max": 90.0, "step": 1.0},
    {"key": "spacing", "type": "float", "label": "Spacing (in)", "default": 0.12,
     "min": 0.01, "max": 2.0, "step": 0.01},
    {"key": "margin", "type": "float", "label": "Inset (in)", "default": 0.0,
     "min": 0.0, "max": 4.0, "step": 0.05},
    {"key": "cross", "type": "bool", "label": "Cross-hatch", "default": False},
    {"key": "true_angle", "type": "bool", "label": "Angle true to the paper",
     "default": False,
     "hint": "Take out the drawing area's own tilt, so 45 means 45 on the page."},
]


def _paper_tilt(quad):
    """How far the area's top edge is turned on the paper, in degrees.

    This is the one thing `ctx.quad` is for: the corners are given in machine
    inches, so they say how the area actually sits, which the area's own
    coordinates deliberately cannot.
    """
    import math

    if not quad:
        return 0.0
    (x0, y0), (x1, y1) = quad[0], quad[1]      # top-left, top-right
    return math.degrees(math.atan2(y1 - y0, x1 - x0))


def _clip(x0, y0, x1, y1, w, h):
    """Liang-Barsky: the part of a segment inside (0,0)-(w,h), or None."""
    dx, dy = x1 - x0, y1 - y0
    t0, t1 = 0.0, 1.0
    for pv, qv in ((-dx, x0), (dx, w - x0), (-dy, y0), (dy, h - y0)):
        if pv == 0:
            if qv < 0:
                return None                     # parallel and outside
            continue
        t = qv / pv
        if pv < 0:
            if t > t1:
                return None
            t0 = max(t0, t)
        else:
            if t < t0:
                return None
            t1 = min(t1, t)
    if t1 - t0 < 1e-12:
        return None
    return ((x0 + t0 * dx, y0 + t0 * dy), (x0 + t1 * dx, y0 + t1 * dy))


def _lines(deg, spacing, w, h, inset):
    """Parallel lines at `deg`, covering the inset rectangle."""
    import math

    a = math.radians(deg)
    ux, uy = math.cos(a), math.sin(a)           # along the lines
    nx, ny = -uy, ux                            # across them
    iw, ih = w - 2 * inset, h - 2 * inset
    if iw <= 0 or ih <= 0 or spacing <= 0:
        return []
    cx, cy = w / 2, h / 2
    reach = (abs(iw) + abs(ih))                 # far enough to cross the box
    span = (abs(iw * nx) + abs(ih * ny)) / 2
    out = []
    k = -span
    while k <= span + 1e-9:
        px, py = cx + nx * k, cy + ny * k
        seg = _clip(px - ux * reach, py - uy * reach,
                    px + ux * reach, py + uy * reach, iw, ih)
        if seg:
            (sx, sy), (ex, ey) = seg
            out.append([(sx + inset, sy + inset), (ex + inset, ey + inset)])
        k += spacing
    return out


def generate(p, ctx):
    """Fill the drawing area with parallel lines, in the area's own inches."""
    turn = -_paper_tilt(ctx.quad) if p.true_angle else 0.0
    out = _lines(p.angle + turn, p.spacing, ctx.width, ctx.height, p.margin)
    if p.cross:
        out += _lines(p.angle + turn + 90.0, p.spacing,
                      ctx.width, ctx.height, p.margin)
    return out
