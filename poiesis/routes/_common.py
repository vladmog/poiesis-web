"""What every route module needs: the app state, and turning errors into HTTP."""
from __future__ import annotations

from copy import copy
from typing import Dict

from fastapi import HTTPException

from .. import server as _server
from ..areas import AreaError, is_rect_quad
from ..artwork import ArtworkError
from ..device import DeviceError
from ..geometry import quad_mean_extent, quad_skew
from ..placement import describe_aspect, mark_guide
from ..project import ProjectError


def state():
    """The one application object. Looked up late so tests can rebuild it."""
    return _server.STATE


def active_project(slug):
    project = state().project
    if slug is not None and project.slug != slug:
        raise HTTPException(409, detail="The active project changed")
    return project


def drawing_edit_candidate(current):
    # Only the edited drawing is copied. Large plots elsewhere in the project
    # stay shared until saving this small edit succeeds.
    project = copy(current)
    project.artworks = copy(project.artworks)
    project.artworks.items = dict(project.artworks.items)
    return project


def busy(exc: Exception) -> HTTPException:
    """A refusal that is about the machine's state, not the request."""
    return HTTPException(status_code=409, detail=str(exc))


def bad(exc: Exception) -> HTTPException:
    """A refusal that is about what was asked for."""
    return HTTPException(status_code=400, detail=str(exc))


def guard(fn, *args, **kwargs):
    """Run something that speaks in domain errors and answer in HTTP ones."""
    try:
        return fn(*args, **kwargs)
    except DeviceError as exc:
        raise busy(exc)
    except (AreaError, ArtworkError, ProjectError) as exc:
        raise bad(exc)
    except ValueError as exc:
        # crop.py refuses a folded or empty quad this way, with wording already
        # aimed at whoever dragged the corner.
        raise bad(exc)


def no_plot_running() -> None:
    if state().device.plot.running:
        raise HTTPException(status_code=409, detail="a plot is running")


def allow_parked(*, areas=(), artworks=()):
    st = state()
    if not st.device.plot.running:
        return
    from ..parked import parked_items
    from ..planning import build_job
    from .plot import collect_items, PlanReq
    travel = tuple(st.settings.travel)
    key = (st.project_revision, travel)
    if st.parked_cache is None or st.parked_cache[:2] != key:
        try:
            items = collect_items(PlanReq(), st.project, canvas=True)
        except HTTPException as exc:
            raise HTTPException(409, detail="Cannot verify parked items until their placement is resolved.") from exc
        plan, _ = build_job(items, travel=travel, want_estimate=False, project_path=st.project.path,
                            areas=st.project.areas, pose=st.project.plotter_pose)
        st.parked_cache = (*key, parked_items(st.project, plan["pieces"], travel))
    parked = st.parked_cache[2]
    if not set(areas).issubset(parked["areas"]) or not set(artworks).issubset(parked["artworks"]):
        raise HTTPException(409, detail="Only items fully outside the plotting area can be edited during a plot.")


# --- the shape the browser sees ---------------------------------------------


def area_row(project, area, travel) -> Dict:
    """One drawing area, with everything the panel and the preview need."""
    quad, problem = project.areas.try_resolve(area.id)
    row = area.to_dict()
    from ..layouts import net_template, guide_drawings
    template = net_template(project,area)
    if template:
        row["net_template"] = template
        row["net_guides"] = {guide:any(a.enabled for a in guide_drawings(project,area,guide))
                             for guide in ("cut","fold")}
        row["net_guides"]["glue_tabs"] = area.net_glue_tabs
    row["quad"] = [list(p) for p in quad] if quad else None
    if quad and area.outline_uv:
        row["boundary"] = area.boundary(quad)
    row["problem"] = problem
    row["depth"] = len(project.areas.ancestors(area.id))
    parent = project.areas.areas.get(area.parent) if area.parent else None
    row["parent_name"] = parent.name if parent else None
    row["artwork_count"] = len(project.artworks.in_area(area.id))
    row["rect"] = list(project.areas.rect_of(area.id)) if area.uv else None
    # Which spelling the editor opens in. A coupled area is typed against its
    # parent, so its own uv answers; anything else is typed against the machine,
    # where being a rectangle means being axis-aligned there.
    row["is_rect"] = (area.uv_is_rect if area.relative and area.uv
                      else (is_rect_quad(quad) if quad else True))
    if quad:
        w, h = quad_mean_extent(quad)
        row["extent_in"] = [w, h]
        row["aspect"] = describe_aspect(w, h)
        row["skew"] = quad_skew(quad)
        tx, ty = travel
        row["out_of_travel"] = any(
            x < -1e-6 or y < -1e-6 or x > tx + 1e-6 or y > ty + 1e-6 for x, y in map(project.plotter_pose.to_machine, quad))
        row["mark_guide"] = mark_guide(w / h, travel=travel) if h else None
    else:
        row["extent_in"] = None
        row["aspect"] = None
        row["skew"] = None
        row["out_of_travel"] = False
        row["mark_guide"] = None
    return row


def artwork_row(project, art) -> Dict:
    row = art.info()
    area = project.areas.areas.get(art.area) if art.area else None
    row["area_name"] = area.name if area else None
    if art.kind == "photo":
        from .. import photo_source
        quad = project.areas.try_resolve(area.id)[0] if area else None
        row["frame_quad"] = photo_source.frame_quad(art, quad)
    return row


def project_state(project=None) -> Dict:
    """The whole editable world, which every mutation returns.

    One shape for every write means the browser never has to work out which of
    several caches a change invalidated - areas move when their parents move,
    artwork is unassigned when an area goes, and names have to stay in step.
    """
    st = state()
    p = st.project if project is None else project
    travel = st.settings.travel
    return {
        "project": p.info(),
        "history": st.history.status(p.path),
        "history_frames": st.history.frames(p.path),
        **({"document_version": st.document_version()} if p is st.project else {}),
        "areas": [area_row(p, a, travel) for a in p.areas.ordered()],
        "artworks": [artwork_row(p, a) for a in p.artworks.ordered()],
        "travel": list(travel),
    }
