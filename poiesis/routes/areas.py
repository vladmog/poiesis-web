"""Drawing areas: making them, placing them, and nesting them.

Four corners captured by jogging the carriage are one way in here, not a
privileged one. The same area can be typed as a rectangle in inches, given as a
fraction of the machine, or given as a fraction of another area - and the last
of those is what makes an area follow its parent around.
"""
from __future__ import annotations

import math
from copy import deepcopy
from typing import Dict, List, Literal, Optional, Tuple

from fastapi import FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from ._common import allow_parked, busy, guard, no_plot_running, project_state, state
from ._resize import ResizeReq, check_base, scaled
from ..areas import (
    CORNER_KEYS, AreaError, Corners, machine_quad, project_into,
    rect_to_quad, to_inches, validate_quad, express_within,
)
from ..device import DeviceError


class NewAreaReq(BaseModel):
    auto_parent: bool = False
    name: str = "Area"
    parent: Optional[str] = None
    # A rectangle, either as fractions of the parent (units "norm") or, at the
    # machine level, as a real length.
    u: float = 0.0
    v: float = 0.0
    w: float = 1.0
    h: float = 1.0
    units: str = "norm"
    kind: Optional[Literal["paper", "region"]] = None


class DrawAreaReq(BaseModel):
    auto_parent: bool = False
    parent: Optional[str] = None
    kind: Literal["paper", "region"] = "region"
    name: Optional[str] = None
    start: Tuple[float, float]
    end: Tuple[float, float]


class TranslateReq(BaseModel):
    delta: Tuple[float, float]
    base: Optional[List[Tuple[float, float]]] = None


class RectReq(BaseModel):
    u: float
    v: float
    w: float
    h: float
    units: str = "norm"


class RenameReq(BaseModel):
    name: str


class ParentReq(BaseModel):
    parent: Optional[str] = None


class CornerReq(BaseModel):
    which: str


class CornersReq(BaseModel):
    corners: Dict


class QuadReq(BaseModel):
    """Four free corners, keyed tl/tr/br/bl, in `units`."""
    corners: Dict[str, List[float]]
    units: str = "norm"


class EnabledReq(BaseModel):
    enabled: bool


def register(app: FastAPI) -> None:

    def project():
        return state().project

    def save() -> Dict:
        state().touch()
        return project_state()

    def commit_canvas(candidate) -> Dict:
        # Drawing/moving is one operation: do not publish in-memory geometry
        # until its atomically replaced project file has been saved.
        try:
            candidate.save()
        except OSError as exc:
            raise AreaError(f"could not save this change: {exc}") from exc
        state().set_project(candidate)
        return project_state()

    def rect_in_machine(req) -> Dict:
        """A rectangle typed against the machine, as machine inches.

        Fractions of the travel and real lengths are two spellings of the same
        thing here, because the machine's own extent is known and fixed.
        """
        travel = state().settings.travel
        if req.units == "norm":
            quad = project_into(machine_quad(travel), rect_to_quad(req.u, req.v, req.w, req.h))
        elif req.units in ("in", "cm", "mm"):
            x, y = to_inches(req.u, req.units), to_inches(req.v, req.units)
            w, h = to_inches(req.w, req.units), to_inches(req.h, req.units)
            quad = rect_to_quad(x, y, w, h)
        else:
            raise AreaError(f"{req.units!r} is not a way to measure an area")
        return quad

    def quad_in_machine(req) -> Dict:
        """Four free corners typed against the machine, as machine inches.

        The same two spellings as `rect_in_machine`: a real length, or a
        fraction of a travel whose extent is known.
        """
        travel = state().settings.travel
        pts = {}
        for k in CORNER_KEYS:
            p = req.corners.get(k)
            if p is None or len(p) != 2:
                raise AreaError(f"corner {k} needs an x and a y")
            x, y = float(p[0]), float(p[1])
            if req.units == "norm":
                pts[k] = [x * travel[0], y * travel[1]]
            elif req.units in ("in", "cm", "mm"):
                pts[k] = [to_inches(x, req.units), to_inches(y, req.units)]
            else:
                raise AreaError(f"{req.units!r} is not a way to measure an area")
        return pts

    @app.get("/api/areas")
    async def list_areas():
        return project_state()

    @app.post("/api/areas")
    async def create_area(req: NewAreaReq):
        def go():
            p = project()
            if req.parent:
                sx, sy = p.areas.parent_unit_scale(req.parent, req.units)
                area = p.areas.add_relative(req.name, req.parent, req.u * sx, req.v * sy,
                                            req.w * sx, req.h * sy, units="norm",
                                            kind=req.kind or "region")
            else:
                area = p.areas.add_absolute(req.name, rect_in_machine(req),
                                            units=req.units)
            area.kind = req.kind or ("region" if req.parent else "paper")
            if area.kind == "region" and (req.auto_parent or "parent" not in req.model_fields_set):
                owner = p.areas.containing_area(p.areas.resolve_checked(area.id), exclude=area.id)
                if owner:
                    p.areas.set_parent(area.id, owner)
            p.select_area(area.id)
            return save()

        return guard(go)

    def drawn_quad(req: DrawAreaReq):
        if not all(math.isfinite(c) for point in (req.start, req.end) for c in point):
            raise AreaError("drawing coordinates must be finite")
        parent = project().areas.resolve_checked(req.parent) if req.parent else None
        points = express_within(parent, (req.start, req.end, req.start, req.end)) if parent else (req.start, req.end)
        a, b = points[:2]
        u, v = min(a[0], b[0]), min(a[1], b[1])
        w, h = abs(a[0] - b[0]), abs(a[1] - b[1])
        local = rect_to_quad(u, v, w, h)
        quad = project_into(parent, local) if parent else local
        why = validate_quad(quad)
        if why:
            raise AreaError(why)
        return (u, v, w, h), quad

    def drawn_parent(req, quad):
        if req.kind == "region" and (req.auto_parent or "parent" not in req.model_fields_set):
            return project().areas.containing_area(quad) or req.parent
        return req.parent

    @app.post("/api/areas/draw-preview")
    async def preview_drawn_area(req: DrawAreaReq):
        def go():
            _, quad = drawn_quad(req)
            return {"quad": [list(p) for p in quad], "parent": drawn_parent(req, quad)}
        return guard(go)

    @app.post("/api/areas/draw")
    async def draw_area(req: DrawAreaReq):
        no_plot_running()
        def go():
            rect, quad = drawn_quad(req)
            p = deepcopy(project())
            name = req.name or ("Paper" if req.kind == "paper" else "Region")
            parent = drawn_parent(req, quad)
            if parent and parent == req.parent:
                area = p.areas.add_relative(name, parent, *rect, kind=req.kind)
            else:
                area = p.areas.add_absolute(name, quad)
                area.kind = req.kind
                if parent:
                    p.areas.set_parent(area.id, parent)
            p.select_area(area.id)
            result = commit_canvas(p)
            result["created_area"] = area.id
            return result
        return guard(go)

    @app.put("/api/areas/{aid}/translate")
    async def translate_area(aid: str, req: TranslateReq):
        allow_parked(areas=[aid])
        def go():
            if not all(math.isfinite(c) for c in req.delta):
                raise AreaError("movement must be finite")
            p = deepcopy(project())
            area = p.areas.get(aid)
            before = p.areas.resolve_checked(aid)
            if req.base is not None and (len(req.base) != 4 or any(
                not all(math.isfinite(c) for c in b) or math.dist(a, b) > 1e-7
                for a, b in zip(before, req.base))):
                raise AreaError("this area changed while moving; try again")
            quad = tuple((x + req.delta[0], y + req.delta[1]) for x, y in before)
            why = validate_quad(quad)
            if why:
                raise AreaError(why)
            if area.relative:
                p.areas.set_uv(aid, express_within(p.areas.resolve_checked(area.parent), quad))
            else:
                p.areas.set_corners(aid, Corners.from_quad(quad))
            return commit_canvas(p)
        return guard(go)

    @app.post("/api/areas/{aid}/select")
    async def select_area(aid: str):
        return guard(lambda: (project().select_area(aid), project_state())[1])

    @app.put("/api/areas/{aid}/resize")
    async def resize_area(aid: str, req: ResizeReq):
        allow_parked(areas=[aid])
        def go():
            area = project().areas.get(aid)
            if area.kind != "region" and not area.reference_photo:
                raise AreaError("Set paper dimensions in Paper settings.")
            if req.reset:
                raise AreaError("regions do not have an automatic size to reset")
            p = deepcopy(project())
            area = p.areas.get(aid)
            before = p.areas.resolve_checked(aid)
            check_base(before, req.base, quad=True)
            quad = scaled(before, req)
            why = validate_quad(quad)
            if why:
                raise AreaError(why)
            if area.relative:
                p.areas.set_uv(aid, express_within(p.areas.resolve_checked(area.parent), quad))
            else:
                p.areas.set_corners(aid, Corners.from_quad(quad))
            return commit_canvas(p)
        return guard(go)

    @app.put("/api/areas/{aid}/name")
    async def rename_area(aid: str, req: RenameReq):
        allow_parked(areas=[aid])
        def go():
            p = project()
            area = p.areas.get(aid)
            area.name = p.areas._unique_name(req.name.strip() or area.name, ignore=aid)
            return save()

        return guard(go)

    @app.put("/api/areas/{aid}/rect")
    async def set_rect(aid: str, req: RectReq):
        allow_parked(areas=[aid])
        """Retype where the area sits - inside its parent, or on the machine."""
        def go():
            p = project()
            area = p.areas.get(aid)
            if area.relative:
                sx, sy = p.areas.parent_unit_scale(area.parent, req.units)
                p.areas.set_rect(aid, req.u * sx, req.v * sy, req.w * sx, req.h * sy)
            else:
                p.areas.set_corners(aid, Corners.from_quad(rect_in_machine(req)))
                area.units = req.units
            return save()

        return guard(go)

    @app.put("/api/areas/{aid}/quad")
    async def set_quad(aid: str, req: QuadReq):
        allow_parked(areas=[aid])
        """Retype the area as four free corners - inside its parent, or on the
        machine. The rectangle is the easy spelling of this, not a separate kind
        of area, so this mirrors `/rect` exactly and differs only in shape."""
        def go():
            p = project()
            area = p.areas.get(aid)
            if area.relative:
                sx, sy = p.areas.parent_unit_scale(area.parent, req.units)
                corners = Corners.from_dict(req.corners)
                if not corners.complete:
                    raise AreaError("all four corners must be set first")
                p.areas.set_uv(aid, tuple((x * sx, y * sy) for x, y in corners.as_quad()))
            else:
                corners = Corners.from_dict(quad_in_machine(req))
                # Typing is not capturing: a jogged area is built one corner at
                # a time and is allowed to be half-finished, but four corners
                # given at once are a finished shape and have to be a usable
                # one. `set_uv` refuses the same things on the nested side.
                why = validate_quad(corners.as_quad())
                if why:
                    raise AreaError(why)
                p.areas.set_corners(aid, corners)
                area.units = req.units
            return save()

        return guard(go)

    @app.put("/api/areas/{aid}/corners")
    async def set_corners(aid: str, req: CornersReq):
        allow_parked(areas=[aid])
        return guard(lambda: (project().areas.set_corners(
            aid, Corners.from_dict(req.corners)), save())[1])

    @app.post("/api/areas/{aid}/corner")
    async def capture_corner(aid: str, req: CornerReq):
        """Take the carriage's current position as one corner of this area."""
        if req.which not in CORNER_KEYS:
            raise HTTPException(status_code=400, detail=f"unknown corner {req.which!r}")
        dev = state().device
        if not dev.connected:
            raise HTTPException(status_code=409, detail="not connected")
        if not dev.position_known:
            raise HTTPException(
                status_code=409,
                detail="position unknown - reset to home before capturing corners")
        return guard(lambda: (project().areas.set_corner(
            aid, req.which, project().plotter_pose.to_canvas(dev.position)), save())[1])

    @app.post("/api/areas/{aid}/clear_corners")
    async def clear_corners(aid: str):
        allow_parked(areas=[aid])
        return guard(lambda: (project().areas.clear_corners(aid), save())[1])

    @app.post("/api/areas/{aid}/goto_corner")
    async def goto_corner(aid: str, req: CornerReq):
        area = guard(lambda: project().areas.get(aid))
        pt = getattr(area.corners, req.which, None)
        if area.relative and (area.corners.complete or not any(area.corners.to_dict().values())):
            quad, _ = project().areas.try_resolve(aid)
            if quad:
                pt = quad[CORNER_KEYS.index(req.which)]
        if pt is None:
            raise HTTPException(status_code=400,
                                detail=f"corner {req.which} is not set yet")
        try:
            return await run_in_threadpool(state().device.goto, *project().plotter_pose.to_machine(pt))
        except DeviceError as exc:
            raise busy(exc)

    @app.post("/api/areas/{aid}/trace")
    async def trace_area(aid: str):
        """Run the pen, up, around the area so the framing can be checked."""
        quad = guard(lambda: project().areas.resolve_checked(aid))

        quad = [project().plotter_pose.to_machine(point) for point in project().areas.get(aid).boundary(quad)]

        def go():
            dev = state().device
            dev.set_pen(True)
            for pt in list(quad) + [quad[0]]:
                dev.goto(pt[0], pt[1])
            return dev.status()

        try:
            return await run_in_threadpool(go)
        except DeviceError as exc:
            raise busy(exc)

    @app.post("/api/areas/{aid}/couple")
    async def couple(aid: str):
        allow_parked(areas=[aid])
        return guard(lambda: (project().areas.couple(aid), save())[1])

    @app.post("/api/areas/{aid}/decouple")
    async def decouple(aid: str):
        allow_parked(areas=[aid])
        return guard(lambda: (project().areas.decouple(aid), save())[1])

    @app.post("/api/areas/{aid}/rectify")
    async def rectify(aid: str):
        allow_parked(areas=[aid])
        """Square a free quad back up to a rectangle of its parent."""
        return guard(lambda: (project().areas.rectify(aid), save())[1])

    @app.put("/api/areas/{aid}/parent")
    async def set_parent(aid: str, req: ParentReq):
        allow_parked(areas=[aid])
        return guard(lambda: (project().areas.set_parent(aid, req.parent), save())[1])

    @app.put("/api/areas/{aid}/enabled")
    async def set_enabled(aid: str, req: EnabledReq):
        allow_parked(areas=[aid])
        def go():
            project().areas.get(aid).enabled = req.enabled
            return save()

        return guard(go)

    @app.delete("/api/areas/{aid}")
    async def delete_area(aid: str):
        allow_parked(areas=[aid])
        def go():
            p = project()
            result = p.delete_area(aid)
            out = save()
            out["deleted"] = result
            return out

        return guard(go)
