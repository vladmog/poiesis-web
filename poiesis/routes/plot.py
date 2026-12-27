"""Previewing and plotting - one area, or everything at once."""
from __future__ import annotations

from copy import deepcopy
from uuid import uuid4
import hashlib
import json
from typing import Dict, List, Optional, Tuple

from fastapi import FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from ..parked import parked_items
from ._common import bad, busy, guard, state
from .. import canvas_bounds, path_cache, planning, script_preview
from ..areas import AreaError
from ..artwork import PHOTO
from ..device import DeviceError


class ResizePreviewReq(BaseModel):
    areas: List[str]
    artworks: List[str]
    document_version: Dict


class PlanReq(BaseModel):
    # What to draw: everything placed, one area's worth, or a single piece.
    scope: str = "all"          # all | area | artwork
    id: Optional[str] = None
    estimate: bool = True
    target: Optional[str] = None
    canvas: bool = False
    wait_for_view: bool = False
    prepared_route: Optional[str] = None
    pen_colors: Optional[List[str]] = None


def collect_items(req: PlanReq, p, *, canvas=False, effective=None) -> List[Tuple[object, tuple, str]]:
    """Find the requested drawings and resolve their physical placement areas."""
    if effective is None:
        effective = guard(script_preview.effective_artworks, p)
    if req.scope == "artwork":
        if not req.id:
            raise bad(ValueError("say which artwork"))
        art = effective.get(req.id) or guard(lambda: p.artworks.get(req.id))
        wanted = [art] if art.enabled or canvas else []
    elif req.scope == "area":
        if not req.id:
            raise bad(ValueError("say which drawing area"))
        guard(lambda: p.areas.get(req.id))
        included = {req.id}
        for area in p.areas.ordered():  # parents precede descendants
            if area.parent in included:
                included.add(area.id)
        # A drawing on the layout itself may span several faces. A face pass
        # includes the portion inside this face, without changing its ownership.
        if p.areas.get(req.id).outline_uv:
            included.update(p.areas.ancestors(req.id))
        wanted = [art for art in p.artworks.ordered() if art.area in included]
        wanted.extend(art for key, art in effective.items()
                      if key not in p.artworks and art.area in included)
    else:
        wanted = [a for a in p.artworks.ordered() if a.area or a.root_placed]

    if req.scope == "all":
        wanted.extend(art for key,art in effective.items() if key not in p.artworks)
    out = []
    for base in wanted:
        art = effective.get(base.id, base)
        if not art.area and art.root_placed:
            if (art.enabled or canvas) and art.clipped:
                out.append((art, ((0,0),(1,0),(1,1),(0,1)), "Canvas"))
            continue
        if not art.area:
            raise HTTPException(
                status_code=400,
                detail=f"{art.name!r} is not placed in a drawing area yet")
        area = guard(lambda: p.areas.get(art.area))
        excluded = not art.enabled or p.areas.area_excluded(area.id)
        if excluded and not canvas:
            continue
        try:
            quad = p.areas.resolve_checked(art.area)
        except AreaError as exc:
            if excluded:
                continue
            raise HTTPException(status_code=400, detail=str(exc))
        # A photo can acquire marks when its frame is resized or reassigned.
        if art.kind != PHOTO and not art.clipped:
            continue
        out.append((art, quad, area.name))
    return out


def register(app: FastAPI) -> None:
    @app.post("/api/preview/resize")
    async def resize_preview(req: ResizePreviewReq):
        st = state()
        def check_version():
            if st.document_version() != req.document_version:
                raise HTTPException(409, "The project changed while resizing.")
        check_version()
        project = st.project
        areas = deepcopy(project.areas)
        owners, ids = set(req.areas), set(req.artworks)
        # Ancestor clips and effects can also change a detached child's ink.
        drawings = [deepcopy(art) for art in project.artworks.ordered() if (art.area or art.root_placed) and
                    (art.id in ids or art.area in owners or owners.intersection(areas.ancestors(art.area)))]
        travel = st.settings.travel
        def build_preview():
            effective = script_preview.effective_artworks(project, preview_errors=[])
            pieces = []
            for base in drawings:
                art = effective.get(base.id, base)
                quad, problem = areas.try_resolve(art.area) if art.area else (((0,0),(1,0),(1,1),(0,1)),None)
                if quad and not problem:
                    pieces.append(planning.canvas_piece(art, quad, project.path, areas, travel))
            return pieces
        pieces = await run_in_threadpool(guard, build_preview)
        check_version()
        return {"pieces": pieces}

    recent_plans = path_cache.RecentPlans()

    def build(req, project, travel, options, canvas, optimize=False):
        trace = {} if canvas and project.project_script and project.project_script["enabled"] else None
        issues = []
        effective = guard(script_preview.effective_artworks, project, trace=trace, preview_errors=issues) if canvas else None
        items = collect_items(req, project, canvas=canvas, effective=effective)
        if not items and not issues:
            raise HTTPException(
                status_code=400,
                detail="nothing to draw - import artwork and place it in a "
                       "drawing area first")
        plan, svg = guard(
            planning.build_job,
            items, travel=travel, plot_options=options,
            want_estimate=req.estimate and not issues,
            project_path=project.path, areas=project.areas, pose=project.plotter_pose,
            scope_area=req.id if req.scope=="area" else None, optimize=optimize, canvas_preview=canvas, pen_colors=req.pen_colors,
        )

        if issues:
            plan.setdefault("effect_errors", []).extend(issues)
        if trace is not None:
            plan["script_trace"] = trace
        return plan, svg

    async def make_plan(req: PlanReq, *, canvas=False) -> Tuple[Dict, str]:
        st = state()
        revision = st.project_revision
        travel = st.settings.travel
        key = None
        if canvas and req.scope == "all":
            try:
                key = canvas_bounds.signature(st.project, travel)
            except OSError:
                pass
        plan, svg = await run_in_threadpool(
            build, req, st.project, travel, st.settings.plot_options(), canvas)
        # Check and publish together on the event loop, where edits also commit.
        if st.project_revision != revision:
            raise HTTPException(409, "The project changed while planning. Try again.")
        if st.settings.travel != travel:
            raise HTTPException(409, "Plotter travel changed while planning. Try again.")
        plan["scope"] = {"scope": req.scope, "id": req.id}
        if canvas and req.scope == "all":
            if key and not plan.get("effect_errors"):
                canvas_bounds.save(st.project, key, plan["pieces"], st.settings.stroke_width_mm)
            plan["parked"] = parked_items(st.project, plan["pieces"], travel)
            st.parked_cache = (revision, travel, plan["parked"])
        st.last_plan = None if plan.get("effect_errors") else {
            "svg": svg, "bounds_ok": plan["bounds"]["ok"], "estimate": plan["estimate"]}
        return plan, svg

    @app.post("/api/plan")
    async def plan(req: PlanReq):
        if not req.canvas or req.scope != "all" or req.pen_colors is not None:
            built, _ = await make_plan(req, canvas=req.canvas)
            return built
        st = state()
        project, revision = st.project, st.project_revision
        options = st.settings.to_dict()
        try:
            volatile = not canvas_bounds.reusable_drawings(project)
            inputs = [canvas_bounds.signature(project, st.settings.travel), options, req.estimate, req.id,
                      st.settings.plot_options()["reordering"]]
            if project.project_script and project.project_script["enabled"]:
                inputs.append("script-trace-v1")
            key = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest().encode() + b'\n'
        except (ValueError, OSError):
            volatile = True
        if volatile:
            built, _ = await make_plan(req, canvas=True)
            return built
        cached = await run_in_threadpool(path_cache.read_canvas, project.path, key, recent_plans)
        if st.project_revision != revision or st.settings.to_dict() != options:
            raise HTTPException(409, "The project or settings changed while planning. Try again.")
        if cached:
            metadata, body = cached
            st.last_plan = metadata["export"]
            st.parked_cache = (revision, st.settings.travel, metadata["parked"])
        else:
            built, _ = await make_plan(req, canvas=True)
            metadata = {"export": st.last_plan, "parked": built["parked"]}
            body = await run_in_threadpool(path_cache.write_canvas, project.path, key, metadata, built, recent_plans)
        if st.project_revision != revision or st.settings.to_dict() != options:
            raise HTTPException(409, "The project or settings changed while planning. Try again.")
        return Response(body, media_type="application/json")

    prepared = None

    def route_key(req):
        st = state()
        return (st.document_version(), st.settings.to_dict(), req.scope, req.id)

    @app.post("/api/plot/optimize")
    async def optimize_plot(req: PlanReq):
        nonlocal prepared
        st = state()
        if st.device.plot.running:
            raise HTTPException(409, "Finish the current plot before optimizing.")
        key = route_key(req)
        plan, svg = await run_in_threadpool(build, req, st.project, st.settings.travel,
                                            st.settings.plot_options(), False, True)
        if key != route_key(req):
            raise HTTPException(409, "The plot changed. Run Optimize again.")
        if req.pen_colors is not None or any(p.get("pen_runs") for p in plan["pieces"]):
            raise HTTPException(400, "Use Plot to choose pens for a layered drawing.")
        if not plan["polylines"]:
            raise HTTPException(400, "No strokes are within plotter travel.")
        token = uuid4().hex
        # Keep one machine-ready job; previews never rerun or overwrite it.
        prepared = (token, key, {"bounds":{"ok":plan["bounds"]["ok"]}, "travel":plan["travel"],
                    "polylines":True, "estimate":plan["estimate"], "strict_order":True,
                    "pieces":[{"in_bounds":p["in_bounds"], "plot_path_count":p["plot_path_count"]}
                              for p in plan["pieces"]]}, svg)
        return {"prepared_route":token, "document_version":key[0], "time_text":(plan["estimate"] or {}).get("time_text"), **plan["optimization"]}

    @app.post("/api/plot")
    async def plot(req: PlanReq):
        target = req.target or state().device.target
        if req.prepared_route and req.pen_colors is not None:
            raise HTTPException(400, "Choose individual pens before optimizing.")
        if req.prepared_route:
            if not prepared or prepared[:2] != (req.prepared_route, route_key(req)):
                raise HTTPException(409, "The prepared route expired. Run Optimize again.")
            built, svg = prepared[2:]
        else:
            built, svg = await make_plan(req)
        outside = not built["bounds"]["ok"]
        if not built["polylines"]:
            if outside:
                return {**state().device.status(), "skipped": True}
            raise HTTPException(status_code=400, detail="nothing to plot")
        try:
            status = await run_in_threadpool(
                state().device.start_plot, svg, built["estimate"], tuple(built["travel"]), target, req.wait_for_view,
                **({"strict_order": True} if built.get("strict_order") else {}))
        except DeviceError as exc:
            raise busy(exc)
        if any(not p["in_bounds"] and p["plot_path_count"] for p in built["pieces"]):
            status["warning"] = "Pen strokes outside plotter travel were omitted."
        return status

    @app.get("/api/plot/status")
    async def plot_status():
        return state().device.status()

    @app.get("/api/plot/simulation/{job_id}")
    async def plot_simulation(job_id: str):
        try:
            trajectory = state().device.simulation_trajectory(job_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="simulation job not found")
        if trajectory is None:
            raise HTTPException(status_code=409, detail="simulation is still being planned")
        return trajectory

    @app.post("/api/plot/simulation/{job_id}/play")
    async def start_playback(job_id: str):
        try:
            return state().device.start_playback(job_id)
        except KeyError:
            raise HTTPException(404, detail="simulation job not found")

    @app.post("/api/plot/stop")
    async def plot_stop():
        try:
            return await run_in_threadpool(state().device.stop_plot)
        except DeviceError as exc:
            raise busy(exc)

    @app.get("/api/plot/svg")
    async def plot_svg():
        if not state().last_plan:
            raise HTTPException(status_code=400, detail="nothing planned yet")
        return JSONResponse({"svg": state().last_plan["svg"]})
