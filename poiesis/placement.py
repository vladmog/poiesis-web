"""Placing artwork into a drawing area, and the readouts that go with it.

A drawing area is four corners on the paper - a `geometry.Quad` in plotter
inches, TL TR BR BL. Where those corners came from is not this module's
business: they may have been captured by jogging the carriage to each one, or
typed in, or derived from a parent area. All that matters here is mapping source
geometry into the quad by bilinear interpolation, which is exactly the "linear
interpolation" the spec asks for and which accepts any convex quadrilateral.

Corners are held in inches from the machine's home corner, so they survive a
motors-off cycle as long as the carriage is returned to home (a mechanical hard
stop) afterwards.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

from .geometry import (
    BBox, Polyline, Quad, bbox, bbox_size, map_quad_uv,
    quad_mean_extent, rotate as rotate_polylines,
)

# AxiDraw V3 / SE-A4 travel, inches. Overridden per model in settings.
TRAVEL_X = 11.81
TRAVEL_Y = 8.58


# --- aspect ratio readout ---------------------------------------------------
#
# The intended workflow is: load the source, read its aspect, mark a rectangle
# of that shape on the paper, then capture those marks. A quad that already
# matches the source aspect wastes no area and needs no letterboxing.

_COMMON_RATIOS: List[Tuple[str, float]] = [
    ("1 : 1", 1.0),
    ("6 : 5", 6 / 5),
    ("5 : 4", 5 / 4),
    ("4 : 3", 4 / 3),
    ("7 : 5", 7 / 5),
    ("√2 : 1", math.sqrt(2)),   # ISO A-series paper
    ("3 : 2", 3 / 2),
    ("16 : 10", 16 / 10),
    ("φ : 1", (1 + math.sqrt(5)) / 2),
    ("16 : 9", 16 / 9),
    ("2 : 1", 2.0),
    ("21 : 9", 21 / 9),
    ("3 : 1", 3.0),
]


def nearest_common_ratio(ratio: float, tol: float = 0.01) -> Optional[str]:
    """Name the nearest well-known ratio within `tol` relative error.

    Portrait ratios are matched against their landscape equivalent and the name
    is inverted, so 1:1.414 reads as "1 : √2".
    """
    if ratio <= 0 or not math.isfinite(ratio):
        return None
    inverted = ratio < 1.0
    r = 1.0 / ratio if inverted else ratio
    best: Optional[Tuple[str, float]] = None
    for name, value in _COMMON_RATIOS:
        err = abs(r - value) / value
        if err <= tol and (best is None or err < best[1]):
            best = (name, err)
    if best is None:
        return None
    name = best[0]
    if inverted:
        left, right = name.split(" : ")
        name = f"{right} : {left}"
    return name


def describe_aspect(w: float, h: float) -> Dict:
    """The aspect readout shown in the UI the moment a source is loaded."""
    if w <= 0 or h <= 0:
        return {"ratio": None, "decimal": None, "common": None, "orientation": "?"}
    ratio = w / h
    return {
        "ratio": ratio,
        "decimal": f"{ratio:.4f} : 1" if ratio >= 1 else f"1 : {1/ratio:.4f}",
        "common": nearest_common_ratio(ratio),
        "orientation": "landscape" if ratio > 1.001 else ("portrait" if ratio < 0.999 else "square"),
    }


def mark_guide(
    ratio: float,
    width_in: Optional[float] = None,
    height_in: Optional[float] = None,
    travel: Tuple[float, float] = (TRAVEL_X, TRAVEL_Y),
) -> Dict:
    """Dimensions for the rectangle to mark on the paper.

    Give a target width or height and get the other side at the source's aspect.
    Also returns the largest rectangle of that aspect that fits the machine's
    travel, as a sensible upper bound.
    """
    out: Dict = {"ratio": ratio}
    if width_in:
        out["width"] = width_in
        out["height"] = width_in / ratio
    elif height_in:
        out["height"] = height_in
        out["width"] = height_in * ratio
    tx, ty = travel
    s = min(tx / ratio, ty) if ratio > 0 else 0.0
    out["max_width"] = s * ratio
    out["max_height"] = s
    return out


# --- fitting ----------------------------------------------------------------

ALIGNMENTS = ("tl", "tc", "tr", "cl", "cc", "cr", "bl", "bc", "br")


@dataclass
class FitResult:
    polylines: List[Polyline] = field(default_factory=list)
    scale: float = 1.0            # source units -> inches (None-ish under stretch)
    scale_x: float = 1.0
    scale_y: float = 1.0
    size_in: Tuple[float, float] = (0.0, 0.0)   # placed size, inches
    source_size: Tuple[float, float] = (0.0, 0.0)
    uv_box: Tuple[float, float, float, float] = (0.0, 0.0, 1.0, 1.0)  # u0,v0,du,dv
    rotation: float = 0.0        # degrees the source was turned before fitting
    letterbox: Tuple[float, float] = (0.0, 0.0)  # unused inches, (horizontal, vertical)
    overflow: bool = False       # actual-size art larger than the drawing area

    def to_dict(self) -> Dict:
        return {
            "scale": self.scale,
            "scale_x": self.scale_x,
            "scale_y": self.scale_y,
            "size_in": list(self.size_in),
            "source_size": list(self.source_size),
            "uv_box": list(self.uv_box),
            "rotation": self.rotation,
            "letterbox": list(self.letterbox),
            "overflow": self.overflow,
        }


def fit(
    polylines: Sequence[Polyline],
    quad: Quad,
    mode: str = "contain",
    align: str = "cc",
    margin: float = 0.0,
    rotate_deg: float = 0.0,
    source_box: Optional[BBox] = None,
    output_quad: Optional[Quad] = None,
) -> FitResult:
    """Place source geometry into a drawing area and map it to inches.

    Modes:
      contain  (default) preserve the source aspect ratio - artwork is never
               assumed to be square and is never stretched
      stretch  fill the quad, accepting the distortion
      actual   treat source units as inches and place at 1:1, for text that
               must come out at a specific cap height

    `source_box` overrides the geometry's own bounding box as the rectangle
    being placed. A crop's frame is not the same thing as the ink inside it:
    artwork that does not reach the crop's edges still has to sit where the
    crop put it, or the surrounding whitespace would be scaled back out.
    """
    src = rotate_polylines(polylines, rotate_deg)

    box = bbox(src)
    if box is None:
        return FitResult()
    if source_box is not None:
        # Turn the frame with the art and re-box it, so the frame keeps bounding
        # what it framed at any angle.
        x0, y0, x1, y1 = source_box
        turned = rotate_polylines([[(x0, y0), (x1, y0), (x1, y1), (x0, y1)]], rotate_deg)
        box = bbox(turned) or box
    minx, miny, _, _ = box
    w, h = bbox_size(box)
    if w <= 0:
        w = 1e-9
    if h <= 0:
        h = 1e-9

    quad_w, quad_h = quad_mean_extent(quad)
    if quad_w <= 0 or quad_h <= 0:
        raise ValueError("the drawing area has zero extent")

    # Margin is an inset in inches, expressed as a fraction of the uv square.
    mu = min(0.49, margin / quad_w) if quad_w > 0 else 0.0
    mv = min(0.49, margin / quad_h) if quad_h > 0 else 0.0
    avail_u, avail_v = 1 - 2 * mu, 1 - 2 * mv
    usable_w, usable_h = quad_w * avail_u, quad_h * avail_v

    overflow = False
    if mode == "stretch":
        du, dv = avail_u, avail_v
        sx, sy = usable_w / w, usable_h / h
        s = math.sqrt(sx * sy)
        placed = (usable_w, usable_h)
    elif mode == "actual":
        s = sx = sy = 1.0
        placed = (w, h)
        du, dv = w / quad_w, h / quad_h
    else:
        s = min(usable_w / w, usable_h / h)
        sx = sy = s
        placed = (w * s, h * s)
        du, dv = placed[0] / quad_w, placed[1] / quad_h

    # Position the used sub-rectangle inside the usable uv box per alignment.
    vert, horiz = align[0], align[1]
    if horiz == "l":
        u0 = mu
    elif horiz == "r":
        u0 = mu + (avail_u - du)
    else:
        u0 = mu + (avail_u - du) / 2
    if vert == "t":
        v0 = mv
    elif vert == "b":
        v0 = mv + (avail_v - dv)
    else:
        v0 = mv + (avail_v - dv) / 2

    mapped: List[Polyline] = []
    for pl in src:
        out: Polyline = []
        for x, y in pl:
            u = u0 + du * ((x - minx) / w)
            v = v0 + dv * ((y - miny) / h)
            out.append(map_quad_uv(output_quad if output_quad is not None else quad, u, v))
        mapped.append(out)

    if output_quad is not None:
        # A canvas resize acts after fitting: it does not refit or reflow the
        # source, and maps directly through these corners even for skewed paper.
        ow, oh = quad_mean_extent(output_quad)
        fx, fy = ow / quad_w, oh / quad_h
        sx, sy, s = sx * fx, sy * fy, s * math.sqrt(fx * fy)
        placed = (placed[0] * fx, placed[1] * fy)

    if mode == "actual":
        overflow = placed[0] > usable_w + 1e-9 or placed[1] > usable_h + 1e-9

    return FitResult(
        polylines=mapped,
        scale=s,
        scale_x=sx,
        scale_y=sy,
        size_in=placed,
        source_size=(w, h),
        uv_box=(u0, v0, du, dv),
        rotation=rotate_deg % 360.0,
        letterbox=(max(0.0, usable_w - placed[0]), max(0.0, usable_h - placed[1])),
        overflow=overflow,
    )


def should_rotate(source_ratio: float, quad: Quad) -> bool:
    """True when rotating 90 degrees would fit materially larger (>2%)."""
    quad_w, quad_h = quad_mean_extent(quad)
    if source_ratio <= 0 or quad_w <= 0 or quad_h <= 0:
        return False
    # Normalise the source to w = ratio, h = 1; the scale factor that results
    # is what decides which orientation fits larger.
    upright = min(quad_w / source_ratio, quad_h)
    turned = min(quad_w, quad_h / source_ratio)
    return turned > upright * 1.02


# --- bounds -----------------------------------------------------------------


def check_bounds(
    polylines: Sequence[Polyline],
    travel: Tuple[float, float] = (TRAVEL_X, TRAVEL_Y),
    tol: float = 0.003,
) -> Dict:
    """Find any geometry outside the machine's travel.

    This report describes the original ink. The planner clips machine output
    independently so reporting tolerance can never expand the plotter's travel.
    """
    tx, ty = travel
    bad: List[Polyline] = []
    worst = 0.0
    for pl in polylines:
        seg: Polyline = []
        for pt in pl:
            x, y = pt
            over = max(-x, -y, x - tx, y - ty)
            if over > tol:
                worst = max(worst, over)
                seg.append(pt)
            elif seg:
                bad.append(seg)
                seg = []
        if seg:
            bad.append(seg)
    return {"ok": not bad, "overflow_in": worst, "segments": bad}
