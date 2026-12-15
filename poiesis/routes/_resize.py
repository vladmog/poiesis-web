"""Shared validation for canvas gestures, expressed in machine inches."""
import math
from typing import List, Optional, Tuple

from pydantic import BaseModel


class ResizeReq(BaseModel):
    scale: Optional[Tuple[float, float]] = None
    anchor: Optional[Tuple[float, float]] = None
    # Areas use four corners; plots use the visible ink's four-number bbox.
    base: Optional[List] = None
    reset: bool = False


def scaled(points, request):
    if request.scale is None or request.anchor is None:
        raise ValueError("resizing needs a scale and an anchor")
    if not all(math.isfinite(v) and v > 0 for v in request.scale):
        raise ValueError("resize scales must be finite and greater than zero")
    if not all(math.isfinite(v) for v in request.anchor):
        raise ValueError("resize anchor must be finite")
    return tuple(tuple(a + (v - a) * s for v, a, s in
                       zip(point, request.anchor, request.scale)) for point in points)


def check_base(actual, base, *, quad=False):
    """Don't install a gesture that started on geometry already edited away.

    Plot plans round coordinates to four decimals, so their visible bounds can
    differ by half a rounding unit. Area corners retain full precision.
    """
    if base is None:
        return
    try:
        expected = [c for point in actual for c in point] if quad else list(actual)
        supplied = [c for point in base for c in point] if quad else list(base)
        if len(base) != 4 or len(supplied) != len(expected):
            raise ValueError()
        tolerance = 1e-7 if quad else 0.00011
        if any(not math.isfinite(c) or abs(c - v) > tolerance
               for c, v in zip(supplied, expected)):
            raise ValueError()
    except (TypeError, ValueError):
        raise ValueError("this element changed while resizing; try again") from None
