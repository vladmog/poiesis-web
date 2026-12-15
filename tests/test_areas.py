"""Drawing areas: nesting, coupling, and the guards that keep quads usable."""
import math
import random

import pytest

from poiesis.areas import (
    MAX_UV, Area, AreaError, AreaSet, Corners, express_within, is_rect_quad,
    machine_quad, project_into, quad_to_rect, rect_to_quad, to_inches,
    validate_quad,
)
from poiesis.geometry import map_quad_uv, quad_is_convex, quad_mean_extent

SHEET = ((1.0, 1.0), (9.0, 1.0), (9.0, 6.0), (1.0, 6.0))          # 8 x 5
KEYSTONE = ((2.0, 1.0), (8.0, 1.0), (10.0, 6.0), (0.0, 6.0))       # leaning
TRAVEL = (11.81, 8.58)


def approx(a, b, tol=1e-9):
    return math.isclose(a, b, abs_tol=tol)


def quads_close(a, b, tol=1e-9):
    return all(math.dist(p, q) <= tol for p, q in zip(a, b))


def sheet_set():
    s = AreaSet()
    s.add_absolute("Paper", SHEET)
    return s


# --- corners ----------------------------------------------------------------

def test_corners_are_incomplete_until_all_four_are_set():
    c = Corners()
    assert not c.complete
    with pytest.raises(AreaError):
        c.as_quad()
    for k, p in zip(("tl", "tr", "br", "bl"), SHEET):
        setattr(c, k, p)
    assert c.complete and c.as_quad() == SHEET


def test_corners_round_trip_through_a_dict():
    c = Corners.from_quad(SHEET)
    assert Corners.from_dict(c.to_dict()).as_quad() == SHEET


def test_a_half_captured_area_refuses_to_resolve():
    s = AreaSet()
    a = s.add_absolute("Paper")
    s.set_corner(a.id, "tl", (1.0, 1.0))
    s.set_corner(a.id, "tr", (9.0, 1.0))
    with pytest.raises(AreaError):
        s.resolve(a.id)


# --- validation -------------------------------------------------------------

def test_a_folded_quad_is_refused():
    bowtie = ((0.0, 0.0), (10.0, 0.0), (0.0, 5.0), (10.0, 5.0))
    assert validate_quad(bowtie)


def test_a_slice_thinner_than_the_pen_is_refused():
    sliver = ((0.0, 0.0), (10.0, 0.0), (10.0, 0.01), (0.0, 0.01))
    assert "too small" in validate_quad(sliver)


def test_a_real_rectangle_passes():
    assert validate_quad(SHEET) is None


# --- units ------------------------------------------------------------------

def test_typed_lengths_convert_to_inches():
    assert approx(to_inches(2.54, "cm"), 1.0)
    assert approx(to_inches(25.4, "mm"), 1.0)
    assert approx(to_inches(3.0, "in"), 3.0)


def test_an_area_typed_in_inches_is_exactly_that_size():
    s = AreaSet()
    a = s.add_absolute("Card", ((0.0, 0.0), (2.0, 0.0), (2.0, 3.0), (0.0, 3.0)))
    w, h = quad_mean_extent(s.resolve(a.id))
    assert approx(w, 2.0) and approx(h, 3.0)


def test_a_rect_of_the_machine_resolves_to_travel_fractions():
    s = AreaSet()
    quad = project_into(machine_quad(TRAVEL), rect_to_quad(0.0, 0.0, 0.5, 0.5))
    a = s.add_absolute("Half", quad)
    w, h = quad_mean_extent(s.resolve(a.id))
    assert approx(w, TRAVEL[0] / 2) and approx(h, TRAVEL[1] / 2)


# --- nesting ----------------------------------------------------------------

def test_a_child_sits_where_its_fraction_says():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    quad = s.resolve(child.id)
    # The sheet runs x 1..9, y 1..6.
    assert quads_close(quad, ((3.0, 2.0), (7.0, 2.0), (7.0, 5.0), (3.0, 5.0)))


def test_a_child_follows_its_parent():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    before = s.resolve(child.id)

    moved = tuple((x + 2.0, y + 1.0) for x, y in SHEET)
    s.set_corners(paper.id, Corners.from_quad(moved))
    after = s.resolve(child.id)
    assert quads_close(after, tuple((x + 2.0, y + 1.0) for x, y in before))


def test_a_child_inherits_its_parents_skew():
    s = AreaSet()
    paper = s.add_absolute("Paper", KEYSTONE)
    child = s.add_relative("Panel", paper.id, 0.0, 0.0, 1.0, 1.0)
    # Filling the parent exactly means becoming the parent.
    assert quads_close(s.resolve(child.id), KEYSTONE)

    inner = s.add_relative("Inner", paper.id, 0.25, 0.0, 0.5, 1.0)
    quad = s.resolve(inner.id)
    # The keystone widens downwards, so the inner panel must widen too.
    top = math.dist(quad[0], quad[1])
    bottom = math.dist(quad[3], quad[2])
    assert bottom > top


def test_nesting_two_deep_composes():
    s = AreaSet()
    paper = s.add_absolute("Paper", KEYSTONE)
    half = s.add_relative("Half", paper.id, 0.0, 0.0, 0.5, 1.0)
    quarter = s.add_relative("Quarter", half.id, 0.0, 0.0, 0.5, 1.0)
    direct = s.add_relative("Direct", paper.id, 0.0, 0.0, 0.25, 1.0)
    # Corners always agree, even though the interiors do not: bilinear composed
    # with bilinear is not bilinear.
    assert quads_close(s.resolve(quarter.id), s.resolve(direct.id), tol=1e-9)


def test_a_rect_child_of_a_convex_parent_is_always_convex():
    rng = random.Random(20260829)
    for _ in range(2000):
        parent = ((rng.uniform(0, 2), rng.uniform(0, 2)),
                  (rng.uniform(6, 9), rng.uniform(0, 2)),
                  (rng.uniform(6, 9), rng.uniform(4, 7)),
                  (rng.uniform(0, 2), rng.uniform(4, 7)))
        if not quad_is_convex(parent):
            continue
        u, v = rng.uniform(0, 0.6), rng.uniform(0, 0.6)
        w, h = rng.uniform(0.05, 1 - u), rng.uniform(0.05, 1 - v)
        assert quad_is_convex(project_into(parent, rect_to_quad(u, v, w, h)))


# --- coupling ---------------------------------------------------------------

def test_decoupling_freezes_the_child_where_it_is():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    frozen = s.resolve(child.id)

    s.decouple(child.id)
    s.set_corners(paper.id, Corners.from_quad(
        tuple((x + 2.0, y + 1.0) for x, y in SHEET)))
    assert quads_close(s.resolve(child.id), frozen)


def test_recoupling_after_the_parent_moved_keeps_the_child_put():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)

    s.decouple(child.id)
    frozen = s.resolve(child.id)
    s.set_corners(paper.id, Corners.from_quad(KEYSTONE))
    s.couple(child.id)
    # Coupling re-expresses where it is; it must not teleport.
    assert quads_close(s.resolve(child.id), frozen, tol=1e-9)


def test_couple_decouple_round_trips_exactly():
    s = AreaSet()
    paper = s.add_absolute("Paper", KEYSTONE)
    child = s.add_relative("Panel", paper.id, 0.2, 0.3, 0.5, 0.4)
    start = s.resolve(child.id)
    for _ in range(50):
        s.decouple(child.id)
        s.couple(child.id)
    assert quads_close(s.resolve(child.id), start, tol=1e-9)


def test_a_child_may_sit_outside_its_parent():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Beside", paper.id, 1.1, 0.0, 0.5, 0.5)
    quad = s.resolve(child.id)
    assert quad[0][0] > 9.0        # clear of the sheet's right edge


def test_a_corner_far_outside_the_parent_is_refused():
    s = sheet_set()
    paper = s.ordered()[0]
    quad = tuple((x + 500.0, y) for x, y in SHEET)
    with pytest.raises(AreaError):
        express_within(s.resolve(paper.id), quad)


def test_a_corner_on_the_vanishing_line_is_refused():
    # Where a keystone's extended edges would meet, there is no single (u, v).
    trap = ((2.0, 0.0), (8.0, 0.0), (10.0, 5.0), (0.0, 5.0))
    on_the_line = map_quad_uv(trap, 0.2, -1.5)
    with pytest.raises(AreaError):
        express_within(trap, (on_the_line, (9.0, 1.0), (9.0, 6.0), (1.0, 6.0)))


# --- rect vs free quad ------------------------------------------------------

def test_a_typed_rect_is_marked_as_one():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    assert child.uv_is_rect
    assert is_rect_quad(child.uv)


def test_recoupling_into_a_moved_parent_can_produce_a_free_quad():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    s.decouple(child.id)
    s.set_corners(paper.id, Corners.from_quad(KEYSTONE))
    s.couple(child.id)
    assert not s.get(child.id).uv_is_rect


def test_rectify_squares_a_free_quad_back_up():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    s.decouple(child.id)
    s.set_corners(paper.id, Corners.from_quad(KEYSTONE))
    s.couple(child.id)
    rect_before = quad_to_rect(s.get(child.id).uv)
    s.rectify(child.id)
    assert s.get(child.id).uv_is_rect
    assert quad_to_rect(s.get(child.id).uv) == pytest.approx(rect_before)


def test_a_rect_that_would_be_degenerate_is_refused():
    s = sheet_set()
    paper = s.ordered()[0]
    with pytest.raises(AreaError):
        s.add_relative("Sliver", paper.id, 0.0, 0.0, 1.0, 0.0001)


# --- the tree ---------------------------------------------------------------

def test_an_area_cannot_be_nested_inside_itself():
    s = sheet_set()
    paper = s.ordered()[0]
    with pytest.raises(AreaError):
        s.set_parent(paper.id, paper.id)


def test_an_area_cannot_be_nested_inside_its_own_child():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.1, 0.1, 0.5, 0.5)
    grand = s.add_relative("Inner", child.id, 0.1, 0.1, 0.5, 0.5)
    with pytest.raises(AreaError):
        s.set_parent(paper.id, grand.id)


def test_reparenting_does_not_move_the_area():
    s = sheet_set()
    paper = s.ordered()[0]
    other = s.add_absolute("Card", ((0.5, 0.5), (5.5, 0.5), (5.5, 4.5), (0.5, 4.5)))
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    before = s.resolve(child.id)
    s.set_parent(child.id, other.id)
    assert quads_close(s.resolve(child.id), before, tol=1e-9)


def test_promoting_to_the_top_level_does_not_move_the_area():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    before = s.resolve(child.id)
    s.set_parent(child.id, None)
    assert quads_close(s.resolve(child.id), before, tol=1e-9)
    assert not s.get(child.id).coupled


def test_deleting_a_parent_leaves_children_exactly_where_they_were():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    grand = s.add_relative("Inner", child.id, 0.1, 0.1, 0.5, 0.5)
    before = {a.id: s.resolve(a.id) for a in (child, grand)}

    s.delete(paper.id)
    for aid, quad in before.items():
        assert quads_close(s.resolve(aid), quad, tol=1e-9)
    assert s.get(child.id).parent is None


def test_deleting_a_middle_area_hands_children_to_the_grandparent():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    grand = s.add_relative("Inner", child.id, 0.1, 0.1, 0.5, 0.5)
    before = s.resolve(grand.id)

    s.delete(child.id)
    assert s.get(grand.id).parent == paper.id
    assert quads_close(s.resolve(grand.id), before, tol=1e-9)
    # Re-attached, so it still follows the sheet.
    assert s.get(grand.id).coupled


# --- surviving a hand-edited file -------------------------------------------

def test_a_dangling_parent_is_cut_loose_rather_than_crashing():
    rows = [
        Area(id="a1", name="Paper", coupled=False,
             corners=Corners.from_quad(SHEET)).to_dict(),
        Area(id="a2", name="Lost", parent="gone", coupled=True,
             uv=rect_to_quad(0, 0, 1, 1),
             corners=Corners.from_quad(SHEET)).to_dict(),
    ]
    s = AreaSet.from_list(rows)
    assert s.get("a2").parent is None
    assert quads_close(s.resolve("a2"), SHEET)


def test_a_loop_of_areas_is_broken_not_fatal():
    rows = [
        Area(id="a1", name="One", parent="a2", coupled=True,
             uv=rect_to_quad(0, 0, 1, 1), corners=Corners.from_quad(SHEET)).to_dict(),
        Area(id="a2", name="Two", parent="a1", coupled=True,
             uv=rect_to_quad(0, 0, 1, 1), corners=Corners.from_quad(SHEET)).to_dict(),
    ]
    s = AreaSet.from_list(rows)
    for aid in ("a1", "a2"):
        quad, why = s.try_resolve(aid)
        assert quad is not None and why is None


def test_the_whole_set_round_trips_through_a_list():
    s = sheet_set()
    paper = s.ordered()[0]
    s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    back = AreaSet.from_list(s.to_list())
    assert [a.name for a in back.ordered()] == [a.name for a in s.ordered()]
    for a in s.ordered():
        assert quads_close(back.resolve(a.id), s.resolve(a.id))


def test_names_do_not_collide():
    s = sheet_set()
    second = s.add_absolute("Paper")
    assert second.name != "Paper"


# --- typing an area as a free quadrilateral ---------------------------------


def test_set_uv_accepts_a_free_quad_and_marks_it_as_one():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    lean = ((0.3, 0.2), (0.8, 0.1), (0.9, 0.7), (0.2, 0.8))
    s.set_uv(child.id, lean)
    assert not s.get(child.id).uv_is_rect
    assert quads_close(s.get(child.id).uv, lean)
    # It lands where the parent's bilinear map says it should.
    assert quads_close(s.resolve(child.id), project_into(SHEET, lean))


def test_set_uv_with_a_rectangle_is_marked_square_again():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    s.set_uv(child.id, ((0.3, 0.2), (0.8, 0.1), (0.9, 0.7), (0.2, 0.8)))
    s.set_uv(child.id, rect_to_quad(0.1, 0.1, 0.5, 0.5))
    assert s.get(child.id).uv_is_rect


def test_a_free_quad_child_still_follows_its_parent():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    lean = ((0.3, 0.2), (0.8, 0.1), (0.9, 0.7), (0.2, 0.8))
    s.set_uv(child.id, lean)
    s.set_corners(paper.id, Corners.from_quad(KEYSTONE))
    # Same fractions, new parent - so it moved, and it inherited the skew.
    assert quads_close(s.resolve(child.id), project_into(KEYSTONE, lean))
    assert quads_close(s.get(child.id).uv, lean)


def test_set_uv_refuses_a_folded_quad():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    before = s.get(child.id).uv
    # tr and br swapped, so two edges cross.
    with pytest.raises(AreaError):
        s.set_uv(child.id, ((0.2, 0.2), (0.8, 0.8), (0.8, 0.2), (0.2, 0.8)))
    assert s.get(child.id).uv == before


def test_set_uv_refuses_a_corner_far_outside_its_parent():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    far = MAX_UV + 1.0
    with pytest.raises(AreaError):
        s.set_uv(child.id, ((0.2, 0.2), (far, 0.2), (far, 0.8), (0.2, 0.8)))


def test_set_uv_refuses_a_quad_too_small_to_draw_in():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    before, before_rect = s.get(child.id).uv, s.get(child.id).uv_is_rect
    # Convex in uv, but under MIN_EXTENT_IN once mapped onto an 8 x 5 sheet.
    with pytest.raises(AreaError):
        s.set_uv(child.id, ((0.5, 0.5), (0.502, 0.5), (0.502, 0.502), (0.5, 0.502)))
    # Rolled back, not left half-applied.
    assert s.get(child.id).uv == before
    assert s.get(child.id).uv_is_rect == before_rect


def test_set_uv_refuses_an_area_with_no_parent():
    s = sheet_set()
    paper = s.ordered()[0]
    with pytest.raises(AreaError):
        s.set_uv(paper.id, rect_to_quad(0.1, 0.1, 0.5, 0.5))


def test_set_uv_refuses_a_decoupled_area():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    s.decouple(child.id)
    with pytest.raises(AreaError):
        s.set_uv(child.id, rect_to_quad(0.1, 0.1, 0.5, 0.5))


def test_a_typed_free_quad_survives_a_round_trip():
    s = sheet_set()
    paper = s.ordered()[0]
    child = s.add_relative("Panel", paper.id, 0.25, 0.2, 0.5, 0.6)
    lean = ((0.3, 0.2), (0.8, 0.1), (0.9, 0.7), (0.2, 0.8))
    s.set_uv(child.id, lean)
    back = Area.from_dict(s.get(child.id).to_dict())
    assert quads_close(back.uv, lean)
    assert back.uv_is_rect is False
