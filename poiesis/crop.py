"""The source-space crop quad: which part of the artwork gets plotted.

Not to be confused with a drawing area, which is a quad on the *paper*. This one
lives in the artwork's own inches and belongs to the piece it was dragged on.
Both are four corners named TL TR BR BL, and confusing them is the easiest
mistake to make here - hence a module of its own, so every call site has to say
which quad it means.

Under `stretch` the two quads meet: the crop's corners are mapped onto the
drawing area's corners, so a keystoned drawing comes out square. Under `contain`
and `actual` the crop still clips and still frames, but its skew is left alone.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple

from .geometry import (
    BBox, Point, Polyline, Quad, bbox, clip_to_quad, quad_is_convex,
    quad_mean_extent, unwarp_quad,
)

# Matches svg_source.DEFAULT_TOLERANCE_IN: de-keystoning bows straight lines, and
# it should not bow them further than the curve importer already allows.
STRAIGHTEN_TOL_IN = 0.002

CORNER_KEYS = ("tl", "tr", "br", "bl")


@dataclass
class Crop:
    """Four corners in source inches, in TL TR BR BL order."""

    tl: Point
    tr: Point
    br: Point
    bl: Point

    def as_tuple(self) -> Quad:
        return (self.tl, self.tr, self.br, self.bl)

    def to_dict(self) -> Dict[str, List[float]]:
        return {k: list(getattr(self, k)) for k in CORNER_KEYS}

    @property
    def extent(self) -> Tuple[float, float]:
        """Width and height from the mean of opposite edges.

        A crop that is a tilted rectangle reports its true side lengths, not the
        larger diagonal box it occupies - the same measure a drawing area
        uses, so the two are comparable in the aspect readout.
        """
        return quad_mean_extent(self.as_tuple())

    @property
    def box(self) -> BBox:
        """The axis-aligned box the quad occupies. The frame under contain."""
        xs = [p[0] for p in self.as_tuple()]
        ys = [p[1] for p in self.as_tuple()]
        return (min(xs), min(ys), max(xs), max(ys))

    @classmethod
    def from_box(cls, box: BBox) -> "Crop":
        """The default crop: a rectangle, normally the source's own ink bbox."""
        x0, y0, x1, y1 = box
        return cls((x0, y0), (x1, y0), (x1, y1), (x0, y1))

    @classmethod
    def from_dict(cls, d: Dict) -> "Crop":
        """Build from {"tl": [x, y], ...}, refusing anything unusable.

        Raises ValueError for a missing corner, a malformed point, or a quad
        that is folded or has no area - the clip and the inverse map both need
        a strictly convex quad, and neither fails loudly on its own.
        """
        pts = {}
        for k in CORNER_KEYS:
            v = d.get(k)
            try:
                pts[k] = (float(v[0]), float(v[1]))
            except (TypeError, ValueError, IndexError, KeyError):
                raise ValueError(f"corner {k} must be a pair of numbers")
        crop = cls(**pts)
        if not quad_is_convex(crop.as_tuple()):
            raise ValueError(
                "the crop corners must make a convex shape - they are folded "
                "over or flattened"
            )
        return crop


def clip(polylines: Sequence[Polyline], crop: Crop) -> List[Polyline]:
    """Discard everything outside the quad, cutting strokes on the boundary."""
    return clip_to_quad(polylines, crop.as_tuple())


def straighten(
    polylines: Sequence[Polyline], crop: Crop, tol: float = STRAIGHTEN_TOL_IN
) -> Tuple[List[Polyline], BBox]:
    """De-keystone clipped geometry onto an axis-aligned rectangle.

    Returns the straightened polylines and the frame `fit` should place. The
    frame is *not* the bounding box of the surviving ink: artwork that does not
    reach the crop's edges has to keep sitting where the crop put it, or the
    whitespace the user dragged in would be scaled straight back out.
    """
    w, h = crop.extent
    out = unwarp_quad(polylines, crop.as_tuple(), (w, h), tol=tol)
    return out, (0.0, 0.0, w, h)


def place(
    clipped: Sequence[Polyline], crop: Optional[Crop], mode: str
) -> Tuple[List[Polyline], Optional[BBox]]:
    """The mode-dependent half, over geometry that is already clipped.

    Clipping does not depend on the fit mode, so callers cache it; this is what
    has to be redone whenever the mode changes. Returns the geometry to place
    and the frame to place it in.

    Without a crop this is the identity and returns no frame, so the uncropped
    path through `fit` stays exactly what it always was.
    """
    if crop is None:
        return list(clipped), None
    if mode == "stretch":
        return straighten(clipped, crop, tol=STRAIGHTEN_TOL_IN)
    # Skew is left alone here, but the frame is still the frame: dragging a
    # corner outward has to add whitespace in every mode, not just stretch.
    return list(clipped), crop.box


def apply(
    polylines: Sequence[Polyline], crop: Optional[Crop], mode: str
) -> Tuple[List[Polyline], Optional[BBox]]:
    """Clip and then place. The whole crop stage, for callers holding raw art."""
    if crop is None:
        return list(polylines), None
    return place(clip(polylines, crop), crop, mode)


def effective_box(polylines: Sequence[Polyline], crop: Optional[Crop]) -> Optional[BBox]:
    """The bbox of what survives the crop, for readouts. None if nothing does."""
    if crop is None:
        return bbox(polylines)
    return bbox(clip(polylines, crop))
