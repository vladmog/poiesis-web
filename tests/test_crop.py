"""The source-space crop quad: inverting it, clipping to it, straightening it."""
import math

import pytest

from poiesis.crop import Crop, apply, clip, straighten
from poiesis.geometry import (
    bbox, clip_to_quad, invert_quad, map_quad_uv, quad_is_convex, unwarp_quad,
)

UNIT = ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))
TRAP = ((2.0, 0.0), (8.0, 0.0), (10.0, 5.0), (0.0, 5.0))
SKEW = ((1.0, 0.5), (5.0, 0.0), (6.0, 4.0), (0.0, 3.5))
# A strong keystone: the worst realistic case for a bowing straight line.
KEYSTONE = ((1.5, 0.0), (3.5, 0.0), (5.0, 3.5), (0.0, 3.5))


# --- the inverse map --------------------------------------------------------

def test_inverse_recovers_the_corners():
    for (u, v), corner in zip([(0, 0), (1, 0), (1, 1), (0, 1)], TRAP):
        assert invert_quad(TRAP, corner) == pytest.approx((u, v), abs=1e-12)


def test_forward_and_inverse_round_trip():
    for i in range(21):
        for j in range(21):
            u, v = i / 20, j / 20
            back = invert_quad(SKEW, map_quad_uv(SKEW, u, v))
            assert back == pytest.approx((u, v), abs=1e-11)


def test_inverse_of_a_parallelogram():
    """e3 is zero, so the quadratic collapses to a linear one."""
    par = ((0.0, 0.0), (4.0, 0.0), (6.0, 3.0), (2.0, 3.0))
    assert invert_quad(par, map_quad_uv(par, 0.3, 0.7)) == pytest.approx((0.3, 0.7))


def test_inverse_when_only_the_side_edges_are_parallel():
    """The quadratic term vanishes here too, though e3 is not zero.

    Keying the degenerate case off e3 would miss this one entirely.
    """
    q = ((0.0, 0.0), (4.0, 0.0), (4.0, 4.0), (0.0, 3.0))
    assert invert_quad(q, map_quad_uv(q, 0.4, 0.6)) == pytest.approx((0.4, 0.6))


def test_inverse_picks_the_root_inside_the_unit_square():
    """Both roots are real; only one is the point the user actually clicked."""
    q = ((1.0, 0.0), (3.0, 0.0), (6.0, 3.0), (-2.0, 3.0))
    u, v = invert_quad(q, map_quad_uv(q, 0.5, 0.5))
    assert (u, v) == pytest.approx((0.5, 0.5))


def test_inverse_stays_on_the_near_branch_just_outside():
    """Clipping leaves points on the boundary that rounding can nudge out."""
    assert invert_quad(TRAP, map_quad_uv(TRAP, 1 + 1e-9, 0.5))[0] > 0.9


def test_a_folded_quad_is_not_convex():
    assert not quad_is_convex(((0, 0), (1, 0), (0, 1), (1, 1)))


def test_a_flattened_quad_is_not_convex():
    assert not quad_is_convex(((0, 0), (1, 0), (2, 0), (3, 0)))
    assert not quad_is_convex(((0, 0), (0, 0), (0, 0), (0, 0)))


def test_winding_either_way_is_convex():
    assert quad_is_convex(UNIT)
    assert quad_is_convex((UNIT[0], UNIT[3], UNIT[2], UNIT[1]))


# --- clipping ---------------------------------------------------------------

def flat(polylines):
    return [c for pl in polylines for pt in pl for c in pt]


def test_clip_keeps_geometry_wholly_inside():
    pl = [[(0.2, 0.2), (0.8, 0.8)]]
    assert flat(clip_to_quad(pl, UNIT)) == pytest.approx(flat(pl))


def test_clip_drops_geometry_wholly_outside():
    assert clip_to_quad([[(5.0, 5.0), (6.0, 6.0)]], UNIT) == []


def test_clip_cuts_exactly_on_the_boundary():
    out = clip_to_quad([[(0.5, 0.5), (0.5, 4.0)]], UNIT)
    assert len(out) == 1
    assert out[0][0] == pytest.approx((0.5, 0.5))
    assert out[0][-1] == pytest.approx((0.5, 1.0), abs=1e-6)


def test_clip_splits_a_polyline_that_leaves_and_returns():
    """Out of the quad and back is two strokes, not one with a jump in it."""
    line = [[(0.5, 0.5), (0.5, 2.0), (0.9, 2.0), (0.9, 0.5)]]
    out = clip_to_quad(line, UNIT)
    assert len(out) == 2
    assert all(y <= 1.0 + 1e-6 for pl in out for _, y in pl)


def test_clip_to_the_bounding_rectangle_is_a_no_op():
    pl = [[(0.0, 0.0), (3.0, 1.0), (1.0, 2.0)]]
    out = clip_to_quad(pl, Crop.from_box(bbox(pl)).as_tuple())
    assert flat(out) == pytest.approx(flat(pl))


def test_clip_never_returns_a_stub():
    """A polyline that only grazes a corner leaves nothing worth plotting."""
    for pl in clip_to_quad([[(1.0, 1.0), (2.0, 2.0)]], UNIT):
        assert len(pl) >= 2


def test_clip_against_a_skewed_quad():
    inside = clip_to_quad([[(3.0, 2.0), (3.5, 2.2)]], SKEW)
    assert len(inside) == 1
    assert clip_to_quad([[(-5.0, 2.0), (-4.0, 2.0)]], SKEW) == []


# --- straightening ----------------------------------------------------------

def test_straighten_maps_the_crop_corners_onto_the_rectangle():
    crop = Crop(*SKEW)
    w, h = crop.extent
    out, frame = straighten([[SKEW[0], SKEW[1], SKEW[2], SKEW[3], SKEW[0]]], crop)
    assert frame == pytest.approx((0.0, 0.0, w, h))
    assert bbox(out) == pytest.approx((0.0, 0.0, w, h), abs=1e-6)


def test_straighten_is_a_plain_shift_for_a_rectangular_crop():
    crop = Crop.from_box((1.0, 1.0, 4.0, 3.0))
    out, _ = straighten([[(2.0, 2.0), (3.0, 2.5)]], crop)
    assert out[0][0] == pytest.approx((1.0, 1.0))
    assert out[0][-1] == pytest.approx((2.0, 1.5))


def test_straighten_subdivides_a_bowing_segment():
    """A bilinear map curves a diagonal; moving only its ends would miss that.

    Without subdivision this line is out by more than half an inch in the
    middle, which is 290x the tolerance the curve importer works to.
    """
    quad = KEYSTONE
    crop = Crop(*quad)
    w, h = crop.extent
    seg = [[quad[0], quad[2]]]                       # corner to opposite corner
    out = unwarp_quad(seg, quad, (w, h), tol=0.002)[0]

    assert len(out) > 2, "the segment was not subdivided at all"

    # Every point of the true image must lie near the polyline we produced.
    def to_box(p):
        u, v = invert_quad(quad, p)
        return (u * w, v * h)

    def dist_to_seg(p, a, b):
        dx, dy = b[0] - a[0], b[1] - a[1]
        n = dx * dx + dy * dy
        t = 0.0 if n == 0 else max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / n))
        return math.dist(p, (a[0] + t * dx, a[1] + t * dy))

    worst = 0.0
    for i in range(1, 500):
        t = i / 500
        p = to_box((quad[0][0] + t * (quad[2][0] - quad[0][0]),
                    quad[0][1] + t * (quad[2][1] - quad[0][1])))
        worst = max(worst, min(dist_to_seg(p, out[j], out[j + 1])
                               for j in range(len(out) - 1)))
    assert worst <= 0.002


# --- the crop stage as a whole ----------------------------------------------

def test_no_crop_is_the_identity():
    pl = [[(0.0, 0.0), (1.0, 1.0)]]
    out, frame = apply(pl, None, "contain")
    assert out == pl and frame is None


def test_contain_clips_but_keeps_the_lean():
    """The quad still frames, so its box is the frame - but nothing straightens."""
    crop = Crop(*SKEW)
    out, frame = apply([[(3.0, 2.0), (3.5, 2.2)]], crop, "contain")
    assert frame == pytest.approx(crop.box)
    assert out[0][0] == pytest.approx((3.0, 2.0))     # untouched, not de-keystoned


def test_stretch_straightens():
    crop = Crop(*SKEW)
    out, frame = apply([[(3.0, 2.0), (3.5, 2.2)]], crop, "stretch")
    assert frame == pytest.approx((0.0, 0.0) + crop.extent)
    assert out[0][0] != pytest.approx((3.0, 2.0))


def test_a_folded_crop_is_refused():
    with pytest.raises(ValueError):
        Crop.from_dict({"tl": [0, 0], "tr": [1, 0], "br": [0, 1], "bl": [1, 1]})


def test_a_malformed_crop_is_refused():
    with pytest.raises(ValueError):
        Crop.from_dict({"tl": [0, 0], "tr": [1, 0], "br": None, "bl": [0, 1]})


def test_extent_of_a_tilted_rectangle_is_its_true_size():
    """Not the larger diagonal box it happens to occupy."""
    a = math.radians(30)
    c, s = math.cos(a), math.sin(a)
    pts = [(0, 0), (4 * c, 4 * s), (4 * c - 2 * s, 4 * s + 2 * c), (-2 * s, 2 * c)]
    assert Crop(*pts).extent == pytest.approx((4.0, 2.0))
