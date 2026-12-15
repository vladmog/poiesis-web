"""Drawing areas: named quads on the paper, optionally nested.

An area is four corners in plotter inches. Where they came from is not special:
they may be captured by jogging the carriage to each one, typed as a rectangle
in inches, centimetres or millimetres, or given as a fraction of another area.
Capturing is one input method among several, not a separate ceremony.

Areas nest. A *relative* area stores its four corners in its parent's unit
square and is resolved through `geometry.map_quad_uv`, the same bilinear map
that places artwork. Two things follow for free: a child moves when its parent
moves, and a child inherits its parent's skew, so a sub-panel of a keystoned
sheet is keystoned to match. A relative area can be *decoupled*, which freezes
its current machine-inch corners and stops it following, and coupled again,
which re-expresses those frozen corners against wherever the parent now is.

Corners are in inches from the machine's home corner, so they survive a
motors-off cycle as long as the carriage is returned to home afterwards.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from .effects import validate_stack
from .geometry import (
    Point, Quad, invert_quad, map_quad_uv, quad_is_convex, quad_mean_extent, quad_signed_area,
)

CORNER_KEYS = ("tl", "tr", "br", "bl")

# How a typed rectangle is spelled. Values are units per inch; "norm" is a
# fraction of the parent and has no fixed size, so it is not in the table.
UNITS = ("norm", "in", "cm", "mm")
PER_INCH: Dict[str, float] = {"in": 1.0, "cm": 2.54, "mm": 25.4}

# `placement.fit` divides by the area's extent, so an area has to have some.
MIN_EXTENT_IN = 0.05

# How far outside its parent a child may sit. Beyond this the inverse bilinear
# map's branch choice stops being trustworthy, and the arrangement is nonsense
# anyway - a child four parent-widths away is not "inside" anything.
MAX_UV = 4.0

# A resolved corner must land back on the corner it came from.
ROUND_TRIP_TOL = 1e-9

# How square a uv quad has to be before it is treated as a plain rectangle.
RECT_TOL = 1e-6


class AreaError(ValueError):
    """A drawing area could not be built or resolved as asked."""


# --- corners ----------------------------------------------------------------


@dataclass
class Corners:
    """Four corners in plotter inches, TL TR BR BL, any of them not yet set.

    Corners are captured one at a time, so until the fourth is in this is a
    partial thing that `geometry.Quad` cannot represent. That incompleteness is
    the whole reason this type exists: everything downstream takes a finished
    quad and should not have to wonder.

    'Top-left' means top-left *of the paper as the user faces it*, which need
    not be anywhere near the machine's own top-left.
    """

    tl: Optional[Point] = None
    tr: Optional[Point] = None
    br: Optional[Point] = None
    bl: Optional[Point] = None

    @property
    def complete(self) -> bool:
        return all(getattr(self, k) is not None for k in CORNER_KEYS)

    def as_quad(self) -> Quad:
        if not self.complete:
            raise AreaError("all four corners must be set first")
        return (self.tl, self.tr, self.br, self.bl)  # type: ignore[return-value]

    def to_dict(self) -> Dict[str, Optional[List[float]]]:
        return {k: (list(getattr(self, k)) if getattr(self, k) else None) for k in CORNER_KEYS}

    @classmethod
    def from_quad(cls, quad: Quad) -> "Corners":
        return cls(*[(float(p[0]), float(p[1])) for p in quad])

    @classmethod
    def from_dict(cls, d: Optional[Dict]) -> "Corners":
        vals: Dict[str, Optional[Point]] = {}
        for k in CORNER_KEYS:
            v = (d or {}).get(k)
            try:
                vals[k] = (float(v[0]), float(v[1])) if v else None
            except (TypeError, ValueError, IndexError):
                raise AreaError(f"corner {k} must be a pair of numbers")
        return cls(**vals)


# --- quad helpers -----------------------------------------------------------


def validate_quad(quad: Quad, min_extent: float = MIN_EXTENT_IN) -> Optional[str]:
    """Why this quad cannot be drawn into, or None if it can.

    Nothing checked the paper quad before areas existed, and a folded one maps
    artwork into a self-crossing mess without complaining. Derived child quads
    are never inspected by eye at all, so they have to be checked here.
    """
    if len(quad) != 4:
        return "a drawing area needs exactly four corners"
    for p in quad:
        if not all(math.isfinite(c) for c in p):
            return "a corner is not a finite coordinate"
    if not quad_is_convex(quad):
        return ("the corners do not make a convex shape - they are folded over "
                "or flattened")
    w, h = quad_mean_extent(quad)
    if w < min_extent or h < min_extent:
        return (f"the area is too small to draw in "
                f"({w:.3f} x {h:.3f} in, minimum {min_extent} in a side)")
    return None


def rect_to_quad(u: float, v: float, w: float, h: float) -> Quad:
    """A rectangle as four corners, TL TR BR BL."""
    return ((u, v), (u + w, v), (u + w, v + h), (u, v + h))


def quad_to_rect(quad: Quad) -> Tuple[float, float, float, float]:
    """The axis-aligned rectangle a quad occupies, as (u, v, w, h)."""
    xs = [p[0] for p in quad]
    ys = [p[1] for p in quad]
    return (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))


def is_rect_quad(quad: Quad, tol: float = RECT_TOL) -> bool:
    """True when the four corners are an axis-aligned rectangle in their space.

    Worth knowing, because a uv rectangle inside a convex parent always resolves
    to a convex child - bilinear maps send straight uv lines to straight edges -
    while a free uv quad sometimes does not. The common case is provably safe
    and only the exception needs guarding.
    """
    tl, tr, br, bl = quad
    return (abs(tl[1] - tr[1]) <= tol and abs(bl[1] - br[1]) <= tol
            and abs(tl[0] - bl[0]) <= tol and abs(tr[0] - br[0]) <= tol
            and tr[0] > tl[0] + tol and bl[1] > tl[1] + tol)


def to_inches(value: float, units: str) -> float:
    """A typed length in `units`, as inches."""
    if units not in PER_INCH:
        raise AreaError(f"{units!r} is not a length unit")
    return value / PER_INCH[units]


def from_inches(inches: float, units: str) -> float:
    if units not in PER_INCH:
        raise AreaError(f"{units!r} is not a length unit")
    return inches * PER_INCH[units]


def machine_quad(travel: Tuple[float, float]) -> Quad:
    """The machine's own reachable rectangle, as a quad."""
    tx, ty = travel
    return ((0.0, 0.0), (tx, 0.0), (tx, ty), (0.0, ty))


def project_into(parent: Quad, uv: Quad) -> Quad:
    """Where a child's unit-square corners land inside its parent."""
    return tuple(map_quad_uv(parent, u, v) for u, v in uv)  # type: ignore[return-value]


def express_within(parent: Quad, quad: Quad) -> Quad:
    """A machine-space quad as unit-square corners of `parent`. Inverse of `project_into`.

    Refused rather than approximated when the answer would not be trustworthy:
    a corner on the parent's vanishing line has no single (u, v), one far
    outside has an unreliable branch, and anything that does not map back to
    where it started means the inversion picked the wrong root.
    """
    out: List[Point] = []
    for corner in quad:
        uv = invert_quad(parent, corner)
        if uv is None:
            raise AreaError(
                "that corner cannot be placed inside the parent area - it sits "
                "where the parent's edges would meet if extended")
        u, v = uv
        if not (math.isfinite(u) and math.isfinite(v)):
            raise AreaError("that corner cannot be placed inside the parent area")
        if abs(u) > MAX_UV or abs(v) > MAX_UV:
            raise AreaError(
                "that corner is too far outside the parent area to stay "
                "attached to it")
        back = map_quad_uv(parent, u, v)
        if math.dist(back, corner) > ROUND_TRIP_TOL * max(1.0, abs(corner[0]) + abs(corner[1])):
            raise AreaError(
                "that corner cannot be placed inside the parent area without "
                "distorting it")
        out.append((u, v))
    return tuple(out)  # type: ignore[return-value]


# --- an area ----------------------------------------------------------------


@dataclass
class Area:
    """One drawing area.

    Exactly one of two things is the truth, and `coupled` says which:

    * absolute (`parent is None`) or decoupled - `corners` is the truth, in
      machine inches, and nothing moves it but the user;
    * coupled to a parent - `uv` is the truth, in the parent's unit square, and
      `corners` is only a cache of where that last resolved to.
    """

    id: str
    name: str
    parent: Optional[str] = None
    coupled: bool = True
    corners: Corners = field(default_factory=Corners)
    uv: Optional[Quad] = None
    uv_is_rect: bool = True
    units: str = "norm"          # how the user last typed it; display only
    enabled: bool = True
    order: int = 0
    kind: Optional[str] = None  # explicit for regions referenced to plotter origin

    outline_uv: list = field(default_factory=list)
    top_edge: int = 0
    seams: list = field(default_factory=list)

    def boundary(self, quad):
        return project_into(quad, self.outline_uv) if self.outline_uv else quad

    last_region_assignment: int = 0  # per-project sequence, zero until a region is assigned
    effects: List[Dict] = field(default_factory=list)
    net_template: Optional[str] = None
    net_glue_tabs: bool = False
    background: Optional[Dict] = None
    reference_photo: bool = False

    @property
    def relative(self) -> bool:
        """True when this area follows a parent rather than standing on its own."""
        return self.parent is not None and self.coupled

    def to_dict(self) -> Dict:
        return {
            "id": self.id,
            "name": self.name,
            "parent": self.parent,
            "coupled": self.coupled,
            "corners": self.corners.to_dict(),
            "uv": [list(p) for p in self.uv] if self.uv else None,
            "uv_is_rect": self.uv_is_rect,
            "units": self.units,
            "enabled": self.enabled,
            "order": self.order,
            "effects": self.effects,
            **({"net_template": self.net_template} if self.net_template else {}),
            **({"net_glue_tabs": True} if self.net_glue_tabs else {}),
            **({"seams":self.seams} if self.seams else {}),
            **({"outline_uv": self.outline_uv, "top_edge": self.top_edge} if self.outline_uv else {}),
            **({"reference_photo":True} if self.reference_photo else {}),
            **({"background":self.background} if self.background else {}),
            "last_region_assignment": self.last_region_assignment,
            "kind": self.kind or ("region" if self.parent else "paper"),
        }

    @classmethod
    def from_dict(cls, d: Dict) -> "Area":
        uv = d.get("uv")
        return cls(
            id=str(d["id"]),
            name=str(d.get("name") or "Area"),
            parent=d.get("parent") or None,
            coupled=bool(d.get("coupled", True)),
            corners=Corners.from_dict(d.get("corners")),
            uv=tuple((float(p[0]), float(p[1])) for p in uv) if uv else None,
            uv_is_rect=bool(d.get("uv_is_rect", True)),
            units=d.get("units") if d.get("units") in UNITS else "norm",
            enabled=bool(d.get("enabled", True)),
            seams=d.get("seams") or [], outline_uv=d.get("outline_uv") or [], top_edge=int(d.get("top_edge", 0)),
            order=int(d.get("order", 0)),
            effects=validate_stack(d.get("effects", [])),
            reference_photo=bool(d.get("reference_photo")),
            background=d.get("background"),
            net_template=d.get("net_template"),
            net_glue_tabs=bool(d.get("net_glue_tabs", False)),
            last_region_assignment=int(d.get("last_region_assignment", 0)),
            kind=d.get("kind") if d.get("kind") in ("paper", "region")
            else ("region" if d.get("parent") else "paper"),
        )


# --- the set of them --------------------------------------------------------

MAX_DEPTH = 32          # a backstop; the cycle check is what really guards this


class AreaSet:
    """Every drawing area in a project, and the tree they form."""

    def __init__(self, areas: Optional[Iterable[Area]] = None) -> None:
        self.areas: Dict[str, Area] = {}
        for a in areas or ():
            self.areas[a.id] = a
        self.repair()

    # --- lookup ---

    def __contains__(self, aid: object) -> bool:
        return aid in self.areas

    def __len__(self) -> int:
        return len(self.areas)

    def get(self, aid: str) -> Area:
        a = self.areas.get(aid)
        if a is None:
            raise AreaError(f"no drawing area {aid!r}")
        return a

    def ordered(self) -> List[Area]:
        """Every area, parents before their children, then by `order` and name."""
        out: List[Area] = []
        by_parent: Dict[Optional[str], List[Area]] = {}
        for a in self.areas.values():
            by_parent.setdefault(a.parent, []).append(a)
        for kids in by_parent.values():
            kids.sort(key=lambda a: (a.order, a.name.lower(), a.id))

        def walk(parent: Optional[str], depth: int) -> None:
            if depth > MAX_DEPTH:
                return
            for a in by_parent.get(parent, ()):
                out.append(a)
                walk(a.id, depth + 1)

        walk(None, 0)
        # Anything unreachable from the root (only possible mid-repair) still
        # gets listed, so nothing silently disappears from the UI.
        if len(out) != len(self.areas):
            seen = {a.id for a in out}
            out.extend(a for a in self.areas.values() if a.id not in seen)
        return out

    def children(self, aid: Optional[str]) -> List[Area]:
        return [a for a in self.ordered() if a.parent == aid]

    def area_excluded(self, aid: str) -> bool:
        if aid is None:
            return False
        return any(not area.enabled
                   for area in (self.get(key) for key in [aid, *self.ancestors(aid)]))

    def seams(self, aid):
        return self.get(aid).seams if aid in self else ()

    def outline_uv(self, aid):
        return self.get(aid).outline_uv if aid in self else ()

    def ancestors(self, aid: str) -> List[str]:
        """Ids from this area's parent up to the root, stopping at any cycle."""
        out: List[str] = []
        seen = {aid}
        node = self.areas.get(aid)
        while node is not None and node.parent is not None:
            if node.parent in seen:
                break
            out.append(node.parent)
            seen.add(node.parent)
            node = self.areas.get(node.parent)
        return out

    # --- integrity ---

    def repair(self) -> List[str]:
        """Make the set resolvable, and say what had to be changed.

        A project file can be hand-edited, so parents that do not exist and
        cycles both have to be survivable. Neither is fixed by throwing the
        areas away: an area that cannot follow its parent still knows where it
        is in machine inches, so it is cut loose rather than deleted.
        """
        notes: List[str] = []
        for a in self.areas.values():
            if a.parent is not None and a.parent not in self.areas:
                notes.append(f"{a.name!r} pointed at a drawing area that is gone")
                a.parent, a.coupled, a.uv = None, False, None
        for a in self.areas.values():
            seen = {a.id}
            node = a
            while node.parent is not None:
                if node.parent in seen:
                    notes.append(f"{a.name!r} was part of a loop of areas")
                    node.parent, node.coupled, node.uv = None, False, None
                    break
                seen.add(node.parent)
                node = self.areas[node.parent]
        for a in self.areas.values():
            if a.relative and a.uv is None:
                notes.append(f"{a.name!r} had no position inside its parent")
                a.coupled = False
            if not a.relative and not a.corners.complete and a.uv is None:
                # Nothing at all to go on; leave it incomplete rather than
                # inventing corners. It simply cannot be plotted into yet.
                pass
        return notes

    # --- resolution ---

    def resolve(self, aid: str) -> Quad:
        """Where this area actually is, in machine inches.

        Walks up to the first area that stands on its own, then maps back down
        through each unit square. Iterative on purpose: a cycle in a hand-edited
        file must be an error, not a blown stack.
        """
        chain: List[Area] = []
        node = self.get(aid)
        seen = {node.id}
        while node.relative:
            parent = self.areas.get(node.parent or "")
            if parent is None:
                break
            chain.append(node)
            if parent.id in seen:
                raise AreaError(f"{node.name!r} and its parent contain each other")
            seen.add(parent.id)
            node = parent
            if len(chain) > MAX_DEPTH:
                raise AreaError("drawing areas are nested too deeply")

        if not node.corners.complete:
            raise AreaError(f"{node.name!r} does not have all four corners yet")
        quad = node.corners.as_quad()
        for child in reversed(chain):
            quad = project_into(quad, child.uv)  # type: ignore[arg-type]
        return quad

    def resolve_checked(self, aid: str) -> Quad:
        """`resolve`, refusing a quad nothing could be drawn into."""
        quad = self.resolve(aid)
        why = validate_quad(quad)
        if why:
            raise AreaError(f"{self.get(aid).name!r} is not a usable drawing area: {why}")
        return quad

    def try_resolve(self, aid: str) -> Tuple[Optional[Quad], Optional[str]]:
        """`resolve` without raising - for listings, where a broken area is a row."""
        try:
            quad = self.resolve(aid)
        except AreaError as exc:
            return None, str(exc)
        return quad, validate_quad(quad)

    def refresh_cache(self, aid: str) -> None:
        """Store where a coupled area currently resolves to, for readouts."""
        quad, _ = self.try_resolve(aid)
        if quad is not None:
            self.get(aid).corners = Corners.from_quad(quad)

    # --- building and editing ---

    def _new_id(self) -> str:
        n = 1
        while f"area{n}" in self.areas:
            n += 1
        return f"area{n}"

    def _unique_name(self, name: str, ignore: Optional[str] = None) -> str:
        taken = {a.name for a in self.areas.values() if a.id != ignore}
        if name not in taken:
            return name
        n = 2
        while f"{name} {n}" in taken:
            n += 1
        return f"{name} {n}"

    def next_order(self) -> int:
        return max((a.order for a in self.areas.values()), default=-1) + 1

    def _paper_for_region(self, region: Area) -> Optional[Area]:
        if region.kind != "region":
            return None
        for aid in self.ancestors(region.id):
            ancestor = self.get(aid)
            if ancestor.kind == "paper":
                return ancestor
        return None

    def containing_area(self, quad: Quad, exclude: Optional[str] = None) -> Optional[str]:
        """Find the tightest enclosing region, then paper, in machine space."""
        matches = []
        for candidate in self.areas.values():
            if candidate.id == exclude or (exclude and exclude in self.ancestors(candidate.id)):
                continue
            frame, problem = self.try_resolve(candidate.id)
            if not frame or problem:
                continue
            try:
                local = express_within(frame, quad)
            except AreaError:
                continue
            if candidate.outline_uv:
                from .region_shapes import cross, edges
                if any(cross(a,b,p) < -ROUND_TRIP_TOL for a,b in edges(candidate.outline_uv) for p in local):
                    continue
            if all(-ROUND_TRIP_TOL <= n <= 1 + ROUND_TRIP_TOL for point in local for n in point):
                matches.append((candidate.kind != "region", abs(quad_signed_area(frame)),
                                -len(self.ancestors(candidate.id)), -candidate.last_region_assignment,
                                -candidate.order, candidate.id))
        return min(matches)[-1] if matches else None

    def record_region_assignment(self, region: Area) -> None:
        paper = self._paper_for_region(region)
        if paper:
            paper.last_region_assignment = 1 + max(
                a.last_region_assignment for a in self.areas.values())

    def add(self, name: str, parent: Optional[str] = None, **kw) -> Area:
        if parent is not None and parent not in self.areas:
            raise AreaError(f"no drawing area {parent!r} to nest inside")
        kw.setdefault("kind", "region" if parent else "paper")
        area = Area(id=self._new_id(), name=self._unique_name(name.strip() or "Area"),
                    parent=parent, order=self.next_order(), **kw)
        self.areas[area.id] = area
        return area

    def add_absolute(self, name: str, quad: Optional[Quad] = None,
                     units: str = "in") -> Area:
        """A top-level area, in machine inches. Corners may be filled in later."""
        area = self.add(name, None, coupled=False, units=units)
        if quad is not None:
            why = validate_quad(quad)
            if why:
                raise AreaError(why)
            area.corners = Corners.from_quad(quad)
        return area

    def parent_unit_scale(self, parent: str, units: str) -> Tuple[float, float]:
        """Convert local lengths to fractions along the parent's two axes."""
        if units == "norm":
            return 1.0, 1.0
        inch = to_inches(1.0, units)
        width, height = quad_mean_extent(self.resolve_checked(parent))
        return inch / width, inch / height

    def add_relative(self, name: str, parent: str, u: float, v: float,
                     w: float, h: float, units: str = "norm", kind: str = "region") -> Area:
        """An area placed as a rectangle inside its parent's unit square.

        A uv rectangle is the safe case: inside a convex parent it always
        resolves to a convex child, so this needs no further guarding.
        """
        if w <= 0 or h <= 0:
            raise AreaError("a drawing area needs a positive width and height")
        area = self.add(name, parent, coupled=True, units=units, kind=kind)
        area.uv = rect_to_quad(u, v, w, h)
        area.uv_is_rect = True
        try:
            self.resolve_checked(area.id)
            self.refresh_cache(area.id)
        except AreaError:
            del self.areas[area.id]
            raise
        self.record_region_assignment(area)
        return area

    def set_rect(self, aid: str, u: float, v: float, w: float, h: float) -> Area:
        """Retype a coupled area's rectangle inside its parent."""
        area = self.get(aid)
        if not area.relative:
            raise AreaError(f"{area.name!r} is not attached to a parent area")
        if w <= 0 or h <= 0:
            raise AreaError("a drawing area needs a positive width and height")
        before, before_rect = area.uv, area.uv_is_rect
        area.uv, area.uv_is_rect = rect_to_quad(u, v, w, h), True
        why = validate_quad(self.resolve(aid))
        if why:
            area.uv, area.uv_is_rect = before, before_rect
            raise AreaError(why)
        self.refresh_cache(aid)
        return area

    def set_uv(self, aid: str, quad: Quad) -> Area:
        """Retype a coupled area's four corners inside its parent's unit square.

        The rectangle case is provably safe - straight uv lines stay straight -
        so `set_rect` needs no shape check. A free quad has to earn it: the
        corners are checked in uv space, where a bad one can be described in the
        terms the user typed, and then again where they actually land.
        """
        area = self.get(aid)
        if not area.relative:
            raise AreaError(f"{area.name!r} is not attached to a parent area")
        if len(quad) != 4:
            raise AreaError("a drawing area needs exactly four corners")
        if not all(math.isfinite(c) for p in quad for c in p):
            raise AreaError("a corner is not a finite number")
        if not quad_is_convex(quad):
            raise AreaError(
                "the four corners must make a convex shape, given in the order "
                "top left, top right, bottom right, bottom left")
        if any(abs(c) > MAX_UV for p in quad for c in p):
            raise AreaError(
                f"a corner sits further than {MAX_UV:g}x outside its parent")
        before, before_rect = area.uv, area.uv_is_rect
        area.uv, area.uv_is_rect = quad, is_rect_quad(quad)
        why = validate_quad(self.resolve(aid))
        if why:
            area.uv, area.uv_is_rect = before, before_rect
            raise AreaError(why)
        self.refresh_cache(aid)
        return area

    def rect_of(self, aid: str) -> Tuple[float, float, float, float]:
        """The rectangle a coupled area occupies in its parent's unit square.

        For a free quad this is its bounding box - what the editor offers if you
        switch it to Rectangle, and what `rectify` snaps it to.
        """
        area = self.get(aid)
        if area.uv is None:
            raise AreaError(f"{area.name!r} is not attached to a parent area")
        return quad_to_rect(area.uv)

    def rectify(self, aid: str) -> Area:
        """Square a free uv quad back up to its bounding rectangle."""
        area = self.get(aid)
        if area.uv is None:
            raise AreaError(f"{area.name!r} is not attached to a parent area")
        u, v, w, h = quad_to_rect(area.uv)
        return self.set_rect(aid, u, v, w, h)

    def set_corner(self, aid: str, which: str, point: Point) -> Area:
        """Set one corner from a machine position - a captured carriage, usually.

        Capturing into a coupled area is a staged edit: nothing moves until the
        fourth corner lands, at which point the area is re-expressed inside its
        parent and goes on following it.
        """
        if which not in CORNER_KEYS:
            raise AreaError(f"unknown corner {which!r}")
        area = self.get(aid)
        # A complete cache describes the previous placement. Start a fresh
        # set of pen measurements while uv keeps the existing region in place.
        draft = Corners() if area.relative and area.corners.complete else area.corners
        corners = replace(draft, **{which: (float(point[0]), float(point[1]))})
        return self.set_corners(aid, corners)

    def set_corners(self, aid: str, corners: Corners) -> Area:
        area = self.get(aid)
        before = area.corners
        area.corners = corners
        if area.relative and corners.complete:
            try:
                self._reattach(area, corners.as_quad())
            except AreaError:
                area.corners = before
                raise
        return area

    def clear_corners(self, aid: str) -> Area:
        """Forget the corners without deleting the area."""
        area = self.get(aid)
        area.corners = Corners()
        if area.relative:
            self.refresh_cache(aid)
        return area

    def _reattach(self, area: Area, quad: Quad) -> None:
        """Re-express a machine-space quad inside the area's current parent."""
        parent_quad = self.resolve(area.parent or "")
        uv = express_within(parent_quad, quad)
        resolved = project_into(parent_quad, uv)
        why = validate_quad(resolved)
        if why:
            raise AreaError(why)
        area.uv, area.uv_is_rect = uv, is_rect_quad(uv)

    # --- coupling ---

    def decouple(self, aid: str) -> Area:
        """Freeze where the area is now and stop it following its parent."""
        area = self.get(aid)
        if area.parent is None:
            raise AreaError(f"{area.name!r} is not inside another area")
        if not area.coupled:
            return area
        area.corners = Corners.from_quad(self.resolve(aid))
        area.coupled = False
        return area

    def couple(self, aid: str) -> Area:
        """Attach a frozen area to its parent again, wherever the parent now is."""
        area = self.get(aid)
        if area.parent is None:
            raise AreaError(f"{area.name!r} is not inside another area")
        if area.coupled:
            return area
        if not area.corners.complete:
            raise AreaError(f"{area.name!r} does not have all four corners yet")
        quad = area.corners.as_quad()
        area.coupled = True
        try:
            self._reattach(area, quad)
        except AreaError:
            area.coupled = False
            raise
        self.refresh_cache(aid)
        return area

    def set_parent(self, aid: str, parent: Optional[str]) -> Area:
        """Move an area under a different parent, or out to the top level.

        The area does not move on the paper: wherever it is now is re-expressed
        against the new parent. A cycle is refused here rather than discovered
        later during resolution.
        """
        area = self.get(aid)
        if parent == area.parent:
            return area
        if parent is not None:
            if parent not in self.areas:
                raise AreaError(f"no drawing area {parent!r} to nest inside")
            if parent == aid or aid in self.ancestors(parent) or parent in self._descendants(aid):
                raise AreaError(
                    f"{area.name!r} cannot be placed inside itself or its own children")

        quad, _ = self.try_resolve(aid)
        was_parent, was_coupled, was_uv = area.parent, area.coupled, area.uv
        area.parent = parent
        if parent is None:
            area.coupled, area.uv = False, None
            if quad is not None:
                area.corners = Corners.from_quad(quad)
            return area

        area.coupled = True
        if quad is None:
            # Nothing to preserve - it had no position yet. Give it the whole
            # parent and let the user type what they meant.
            area.uv, area.uv_is_rect = rect_to_quad(0.0, 0.0, 1.0, 1.0), True
        else:
            try:
                self._reattach(area, quad)
            except AreaError:
                area.parent, area.coupled, area.uv = was_parent, was_coupled, was_uv
                raise
            self.refresh_cache(aid)
        self.record_region_assignment(area)
        return area

    def _descendants(self, aid: str) -> List[str]:
        """Every area nested under this one, however deep."""
        kids: Dict[Optional[str], List[str]] = {}
        for a in self.areas.values():
            kids.setdefault(a.parent, []).append(a.id)
        out: List[str] = []
        stack = list(kids.get(aid, ()))
        seen = {aid}
        while stack:
            node = stack.pop()
            if node in seen:
                continue
            seen.add(node)
            out.append(node)
            stack.extend(kids.get(node, ()))
        return out

    # --- removal ---

    def delete(self, aid: str) -> List[Area]:
        """Remove an area, leaving its children exactly where they are.

        Cascading would destroy work and orphaning would leave ids pointing at
        nothing, so children are promoted instead: each is resolved first, given
        those machine-inch corners, and handed to its grandparent. Nothing moves
        on the paper, and a child that can be re-attached to the grandparent
        goes on following it.
        """
        area = self.get(aid)
        grandparent = area.parent
        promoted: List[Area] = []
        for child in [a for a in self.areas.values() if a.parent == aid]:
            quad, _ = self.try_resolve(child.id)
            if quad is not None:
                child.corners = Corners.from_quad(quad)
            child.parent, child.coupled, child.uv = grandparent, False, None
            if grandparent is not None and child.corners.complete:
                try:
                    self.couple(child.id)
                except AreaError:
                    pass        # stays frozen where it is; nothing is lost
            promoted.append(child)
        del self.areas[aid]
        return promoted

    # --- serialisation ---

    def to_list(self) -> List[Dict]:
        return [a.to_dict() for a in self.ordered()]

    @classmethod
    def from_list(cls, rows: Optional[Sequence[Dict]]) -> "AreaSet":
        rows = rows or ()
        areas = cls(Area.from_dict(r) for r in rows)
        if not any("last_region_assignment" in row for row in rows):
            # Older files stored drawing order, but no assignment history.
            # Use surviving regions in creation order as the initial preference.
            ordered = sorted(areas.areas.values(), key=lambda area: area.order)
            for sequence, region in enumerate(ordered, start=1):
                paper = areas._paper_for_region(region)
                if paper:
                    paper.last_region_assignment = sequence
        return areas
