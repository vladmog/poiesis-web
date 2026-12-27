"""Turning a loaded source into a toolpath for a drawing area.

This is the whole pipeline in one place - crop, fit, apply effects, clip to travel, serialise -
and it is deliberately free of application state. Everything it needs arrives as
an argument, which is what lets one plan be built per drawing area without the
caller juggling globals.
"""
from __future__ import annotations

import json
from collections import Counter
from dataclasses import replace
from math import dist
from typing import Dict, List, Optional, Sequence, Tuple

from . import route_order
from . import crop as crop_mod, effects, text_source
from .crop import Crop
from .geometry import EffectPointLimit, Polyline, Quad, bbox, clip_to_polygon, clip_to_travel, quad_mean_extent, rotated_extent
from .placement import check_bounds, fit
from .plotter import estimate, to_svg, travel_precision
from .region_shapes import edges


def round_polylines(polylines, places: int = 4, *, travel=None) -> List:
    xp, yp = travel_precision(travel, places) if travel is not None else (places, places)
    return [[[round(x, xp), round(y, yp)] for x, y in pl] for pl in polylines]


def _travel_paths(lines, travel):
    strokes = [line for line in lines if len(line) >= 2]
    reachable, reentries = clip_to_travel(strokes, travel)
    # Suppress arithmetic noise on a reachable boundary. Retain exact bounds
    # diagnostics for parked drawings, even when they narrowly miss the bed.
    bounds = check_bounds(strokes, travel=travel, tol=1e-10 if reachable else 0.0)
    return reachable, reentries, bounds


def _plot_output(reachable, reentries, travel, plot_options, want_estimate):
    """Share the clipped job between the plot review, estimate, simulation and device."""
    svg = to_svg(reachable, travel=travel, layer_starts=reentries)
    report = estimate(svg, plot_options or {}).to_dict() if want_estimate and reachable else None
    return {
        "polylines": round_polylines(reachable, travel=travel),
        "pen_lift_before": sorted(reentries),
        "travel": list(travel),
        "estimate": report,
    }, svg


# --- text wrapped to its drawing area ---------------------------------------


def _single_line_width(raw: str, opts: Dict) -> float:
    """Width of the text set as one unwrapped line - the widest column worth trying."""
    probe = dict(opts)
    probe["wrap_width_in"] = None
    w, _, _ = text_source.measure_block(raw, text_source.TextOptions.from_dict(probe))
    return w


def area_wrap_width(raw: str, opts: Dict, avail_w: float, avail_h: float,
                    rotate_deg: float = 0.0) -> float:
    """The column width that makes area-wrapped text fill the space available.

    Wrapping to the area's own width sounds right but is not. A long text
    wrapped that wide becomes a very tall block, and contain-fit then scales it
    down to fit the *height* - leaving most of the width empty, with the line
    breaks landing at a column the text never occupies. On a 1.9 x 6.5 in area
    a four-sentence paragraph used 26% of the width, gaps of 0.7 in a side.

    Rotation is part of the question, because the fit sees the *bounding box*
    of the turned block, not the block: the column that fills a landscape area
    at 0 degrees is not the one that fills it at 30. So rather than solve for a
    target aspect ratio, score each candidate column by how large contain-fit
    would then place it, and keep the best. Layout steps as lines break, so
    sample the range and refine around the winner instead of assuming a smooth
    curve to bisect.
    """
    avail_w = max(0.1, avail_w)
    avail_h = max(0.1, avail_h)
    probe = dict(opts)

    def placed_scale(width: float) -> float:
        """How far contain-fit could scale the block set to this column."""
        probe["wrap_width_in"] = width
        w, h, _ = text_source.measure_block(raw, text_source.TextOptions.from_dict(probe))
        if w <= 0 or h <= 0:
            return 0.0
        bw, bh = rotated_extent(w, h, rotate_deg)
        return min(avail_w / bw, avail_h / bh)

    # Never go narrower than the widest word: the column could not be honoured
    # below that anyway, and every line would be flagged as overflowing it.
    lo = max(0.05, text_source.widest_word(
        raw, text_source.TextOptions.from_dict(probe)))
    hi = max(lo * 1.01, _single_line_width(raw, opts))

    def best_of(a: float, b: float, steps: int) -> float:
        """Widest-scaling column among `steps` samples across [a, b]."""
        best, best_s = a, -1.0
        for i in range(steps):
            w = a + (b - a) * i / (steps - 1)
            s = placed_scale(w)
            if s > best_s:
                best, best_s = w, s
        return best

    # Two passes: a coarse sweep to find the neighbourhood, then a fine one
    # inside it. The first is geometric because the interesting columns bunch
    # up at the narrow end.
    coarse = [lo * (hi / lo) ** (i / 19) for i in range(20)]
    scales = [placed_scale(w) for w in coarse]
    i = max(range(20), key=lambda k: scales[k])
    return best_of(coarse[max(0, i - 1)], coarse[min(19, i + 1)], 12)


def wrap_width_for_quad(raw: str, opts: Dict, quad: Quad, margin: float,
                        rotate_deg: float = 0.0) -> float:
    """`area_wrap_width` against a drawing area, less its margin."""
    qw, qh = quad_mean_extent(quad)
    return area_wrap_width(raw, opts, qw - 2 * margin, qh - 2 * margin, rotate_deg)


def layout_text(raw: str, options: Dict, quad: Optional[Quad] = None,
                margin: float = 0.0, rotate_deg: float = 0.0):
    """Lay text out as polylines, choosing the column when it wraps to an area.

    Returns the laid-out geometry alongside the options actually used, so the
    caller can store the column that was chosen and notice when it drifts.
    """
    opts = dict(options or {})
    if opts.get("wrap_to_area") and quad is not None:
        opts["wrap_width_in"] = wrap_width_for_quad(raw, opts, quad, margin, rotate_deg)
    topts = text_source.TextOptions.from_dict(opts)
    return text_source.render(raw, topts), opts, topts


# --- the plan ---------------------------------------------------------------


def build_plan(
    clipped: Sequence[Polyline],
    crop: Optional[Crop],
    quad: Quad,
    *,
    mode: str,
    align: str,
    margin: float,
    rotate_deg: float,
    travel: Tuple[float, float],
    plot_options: Optional[Dict] = None,
    want_estimate: bool = True,
) -> Tuple[Dict, str]:
    """Map already-clipped source geometry into one drawing area.

    Returns the plan and the travel-sized SVG it serialises to - the same string
    that will be handed to the machine, so what was previewed is what is plotted.
    """
    # The crop was applied in unrotated source space, because the user crops
    # what they see and rotation is a placement choice made afterwards. Under
    # stretch this also de-keystones, so the crop's corners reach the area's.
    geom, source_box = crop_mod.place(clipped, crop, mode)

    result = fit(geom, quad, mode=mode, align=align, margin=margin,
                 rotate_deg=rotate_deg, source_box=source_box)
    reachable, reentries, bounds = _travel_paths(result.polylines, travel)
    plan, svg = _plot_output(reachable, reentries, travel, plot_options, want_estimate)
    plan.update({
        "fit": result.to_dict(),
        "bounds": {
            "ok": bounds["ok"],
            "overflow_in": bounds["overflow_in"],
            "segments": round_polylines(bounds["segments"]),
        },
        "quad": [list(p) for p in quad],
    })
    return plan, svg


# --- many areas at once -----------------------------------------------------


def refresh_text(art, quad: Quad) -> bool:
    """Re-wrap area-fitted text when the area, rotation or margin has moved.

    Text wrapped to fill an area depends on the shape it is filling, and that is
    chosen after the text was typed. Rather than re-lay it out on every keypress,
    notice here that the column it was set to is no longer the one that fills
    the area, and fix it before planning.
    """
    from .artwork import TEXT          # local: artwork imports nothing from here

    if art.kind != TEXT or not art.members:
        return False
    m = art.members[0]
    opts = m.text_options
    if not opts.get("wrap_to_area") or not m.raw_text:
        return False
    want = wrap_width_for_quad(m.raw_text, opts, quad, art.margin, art.rotate_deg)
    if abs((opts.get("wrap_width_in") or 0.0) - want) <= 1e-6:
        return False
    opts["wrap_width_in"] = want
    topts = text_source.TextOptions.from_dict(opts)
    laid = text_source.render(m.raw_text, topts)
    m.polylines = laid.polylines
    m.detail = {"lines": laid.line_count, "overflowed": laid.overflowed,
                "font": topts.font, "size_in": topts.size_in}
    art.invalidate()
    return True


def _same_size(was, quad: Quad) -> bool:
    """Is a generated drawing still the size of the area it is drawn into?"""
    if not was:
        return False
    w, h = quad_mean_extent(quad)
    return abs(was[0] - w) <= 1e-6 and abs(was[1] - h) <= 1e-6


def refresh_generated(art, quad: Quad, project_path=None, boundary_uv=(), seams=()) -> bool:
    """Re-run a generated drawing whose inputs have moved out from under it.

    Two things can go stale. The generator's own file may have been edited -
    saving it in an editor is the gesture that means "use this now", so noticing
    costs one stat and buys the whole edit-and-look loop. And a generator drawing
    in its area's own inches depends on the shape it is filling, which is chosen
    after the generator was picked; rather than re-run it on every corner nudge,
    notice here that the size it was last drawn against is no longer the area's.

    This never raises. Every piece of a job is planned in one pass, so letting one
    broken generator out of here would take the whole preview with it, including
    the pieces that are fine. The last good drawing stays on the canvas and the
    artwork row says in red what went wrong - the same choice `areas.try_resolve`
    makes, where a broken area is a row rather than an exception.
    """
    from .artwork import AREA_LOCAL, GEN
    from . import generators

    if art.kind != GEN or not art.members:
        return False
    m = art.members[0]
    if m.detail.get("source") != generators.stamp(m.generator or "", project_path):
        pass                          # the generator file itself was edited
    elif (m.detail.get("space") == AREA_LOCAL
          and (not _same_size(m.detail.get("area_size"), quad) or
               m.detail.get("seams", []) != list(seams) or m.detail.get("boundary_uv", []) != list(map(list,boundary_uv)))):
        pass                          # the area it draws into has moved
    else:
        return False
    try:
        res = generators.render(m.generator or "", m.gen_params,
                                project_path=project_path, quad=quad,
                                area_name=art.area, boundary_uv=boundary_uv, seams=seams)
    except Exception as exc:                                # noqa: BLE001
        m.detail["error"] = str(exc)
        return False
    m.polylines, m.gen_params, m.detail = res.polylines, res.params, res.detail
    art.invalidate()
    return True


def place_area_local(art, quad: Quad, output_quad=None):
    """Map (0,0)-(w,h) edge to edge onto the area's four corners.

    Fit, alignment, margin and rotation are choices about where a drawing sits
    inside an area. This drawing *is* the area: it was made against these very
    dimensions, so there is nothing left to choose. The neutral arguments below
    are that statement, and they go through the one mapping loop in `fit` so
    skew can never behave differently on this path than on any other.
    """
    w, h = quad_mean_extent(quad)
    return fit(art.clipped, quad, mode="stretch", align="cc", margin=0.0,
               rotate_deg=0.0, source_box=(0.0, 0.0, w, h), output_quad=output_quad)


def _prepare_artwork(art, quad, project_path, boundary_uv, seams):
    from .artwork import PHOTO
    from . import photo_source

    if art.kind == PHOTO:
        frame = photo_source.frame_quad(art, quad)
        try:
            photo_source.refresh(art, frame, project_path)
        except (OSError, ValueError) as exc:
            member = art.members[0]
            member.polylines = []
            member.detail["error"] = str(exc)
            art.invalidate()
        return

    quad, boundary_uv, seams = art.fitting_space(quad, boundary_uv, seams)
    refresh_text(art, quad)
    refresh_generated(art, quad, project_path, boundary_uv, seams)


def place_artwork(art, quad: Quad, project_path=None, boundary_uv=(), seams=()):
    """Map one artwork into one drawing area. Returns a placement.FitResult."""
    _prepare_artwork(art, quad, project_path, boundary_uv, seams)
    return _place_prepared(art, quad)


def _place_prepared(art, quad):
    from .artwork import AREA_LOCAL, CAD, PHOTO
    from .areas import project_into
    from . import photo_source

    if art.kind == PHOTO:
        return place_area_local(art, photo_source.frame_quad(art, quad))
    output_quad = project_into(quad, art.canvas_frame) if art.canvas_frame is not None else None
    quad, _, _ = art.fitting_space(quad)
    if art.space == AREA_LOCAL:
        return place_area_local(art, quad, output_quad)
    # The crop was applied in unrotated source space, because the user crops what
    # they see and rotation is a placement choice made afterwards. Under stretch
    # this also de-keystones, so the crop's corners reach the area's.
    geom, source_box = crop_mod.place(art.clipped, art.crop, art.fit_mode)
    if art.kind == CAD and art.crop is None:
        # Camera framing belongs to the drawing, including its empty margins.
        source_box = (0.0, 0.0, 1.0, 1.0)
    return fit(geom, quad, mode=art.fit_mode, align=art.align, margin=art.margin,
               rotate_deg=art.rotate_deg, source_box=source_box, output_quad=output_quad)


def effect_frame(art, result, quad):
    """The pre-effect artwork frame, including placement, margins and canvas resize."""
    from .areas import project_into

    base = project_into(quad, art.canvas_frame) if art.canvas_frame is not None else quad
    u, v, width, height = result.uv_box
    # For a straight vertical or horizontal drawing the other dimension has
    # no physical extent. Use the placement frame across that axis.
    if width < 1e-7:
        u, width = 0., 1.
    if height < 1e-7:
        v, height = 0., 1.
    return effects.subquad(base, u, v, u + width, v + height)


def effect_paths(art, result, quad, areas):
    """Run the drawing's stack first, then its immediate owner up to the root."""
    lines = result.polylines
    if art.effects:
        lines = effects.apply_stack(lines, effect_frame(art, result, quad), art.effects)
    if areas is not None and art.area:
        for owner in [art.area, *areas.ancestors(art.area)]:
            stack = areas.get(owner).effects
            if stack:
                frame = quad if owner == art.area else areas.resolve_checked(owner)
                lines = effects.apply_stack(lines, frame, stack)
            area = areas.get(owner)
            if area.outline_uv:
                lines = clip_to_polygon(lines, area.boundary(areas.resolve_checked(owner)))
    return lines


def _placement_key(art, quad, areas):
    # Evaluated only for drawings known to share source buffers, after refreshing
    # any source inputs. Include each ancestor that transforms or masks the ink.
    owners = []
    if areas and art.area:
        for aid in [art.area, *areas.ancestors(art.area)]:
            owner = areas.get(aid)
            if owner.effects or owner.outline_uv:
                owners.append((areas.resolve_checked(aid), owner.effects, owner.outline_uv))
    return json.dumps([[(id(m.polylines), m.crop.to_dict() if m.crop else None) for m in art.members],
                       quad, art.kind, art.space, art.placement(), art.reference,
                       art.crop.to_dict() if art.crop else None, art.effects, owners], sort_keys=True)


def pen_layers(art, result, paths, quad, areas):
    """Count each pen's output after effects and polygon clipping."""
    if art.merged or not art.members:
        return {}
    runs = art.members[0].detail.get("pen_runs")
    if not runs:
        return {}
    if sum(n for _, n in runs) != len(result.polylines):
        raise ValueError("Cannot identify pens after cropping. Disable interval colors first.")
    i = 0
    layers = []
    for color, n in runs:
        part = replace(result, polylines=result.polylines[i:i+n])
        lines = effect_paths(art, part, quad, areas)
        i += n
        if lines:
            layers.append([color, len(lines)])
    if sum(n for _, n in layers) != len(paths):
        raise ValueError("This effect changes pen grouping. Disable interval colors first.")
    return {"pen_runs": layers}


def canvas_piece(art, quad, project_path, areas, travel):
    """Editing ink and handle geometry, independent of machine travel and timing."""
    result, paths = placed_paths(art, quad, project_path, areas)
    return {
        **pen_layers(art, result, paths, quad, areas),
        "artwork": art.id, "area": art.area, "quad": quad,
        "polylines": round_polylines(paths, travel=travel),
        "placement_bounds": bbox(result.polylines),
        "effect_quad": effect_frame(art, result, quad),
    }


def placed_paths(art, quad, project_path, areas, scope_area=None, shared=None):
    """Resolve a drawing in canvas inches before applying any device travel limits."""
    outline = areas.get(art.area).outline_uv if areas and art.area else ()
    seams = areas.seams(art.area) if areas else ()
    _prepare_artwork(art, quad, project_path, outline, seams)
    if shared is not None and scope_area is None:
        key = _placement_key(art, quad, areas)
        if key not in shared:
            result = _place_prepared(art, quad)
            shared[key] = result, effect_paths(art, result, quad, areas)
        return shared[key]
    result = _place_prepared(art, quad)
    face = areas.get(scope_area) if scope_area and areas else None
    if not (face and face.outline_uv and art.area in areas.ancestors(scope_area)):
        return result, effect_paths(art, result, quad, areas)
    if areas.area_excluded(scope_area):
        return result, None

    boundary = face.boundary(areas.resolve_checked(scope_area))
    if art.net_guide == "tabs" and art.area == face.parent and face.seams:
        # A tab's cut path starts and ends at its own face edge. Identify it
        # before ancestor effects and masks can split the open path into pieces.
        attached = [line for line in result.polylines if _tab_on_face(line, boundary)]
        paths = effect_paths(art, replace(result, polylines=attached), quad, areas)
    else:
        paths = clip_to_polygon(effect_paths(art, result, quad, areas), boundary)
    return result, paths or None


def _tab_on_face(line, boundary):
    if len(line) < 4:
        return False
    for a, b in edges(boundary):
        tolerance = 1e-7 * max(1.0, dist(a, b))
        for start, end in ((a, b), (b, a)):
            if dist(line[0], start) <= tolerance and dist(line[-1], end) <= tolerance:
                return True
    return False


def build_job(
    items: Sequence[Tuple[object, Quad, str]],
    travel: Tuple[float, float],
    plot_options: Optional[Dict] = None,
    want_estimate: bool = True,
    project_path=None,
    areas=None,
    pose=None,
    scope_area=None,
    optimize=False,
    canvas_preview=False,
    pen_colors=None,
) -> Tuple[Dict, str]:
    """Plan every artwork in `items` as one job.

    `items` is (artwork, its area's quad, the area's name). Everything lands in a
    single travel-sized SVG. Pieces retain their complete geometry for editing.
    The top-level paths, SVG and time estimate use only reachable strokes.
    """
    pieces: List[Dict] = []
    reachable: List[Polyline] = []
    reentries = set()
    outside: List[Polyline] = []
    overflow = 0.0
    offenders: List[str] = []

    effect_errors = []
    strict_order = False
    reorderable = []
    sources = Counter(id(art.members[0].polylines) for art, _, _ in items if art.members)
    shared = {}
    for art, quad, area_name in items:
        reuse = art.members and sources[id(art.members[0].polylines)] > 1
        try:
            result, paths = placed_paths(art, quad, project_path, areas, scope_area, shared if reuse else None)
        except EffectPointLimit as exc:
            message = f"{art.name} ({area_name}): {exc}"
            if not canvas_preview:
                raise EffectPointLimit(message) from exc
            effect_errors.append(message)
            continue
        if paths is None:
            continue
        excluded = not art.enabled or (areas is not None and areas.area_excluded(art.area))
        metadata = pen_layers(art, result, paths, quad, areas)
        if pen_colors is not None:
            offset = 0
            selected = []
            for color, count in metadata.get("pen_runs", [("#000000", len(paths))]):
                if color in pen_colors:
                    selected.extend(paths[offset:offset+count])
                offset += count
            paths = selected
            metadata = {}
        machine_paths = [] if excluded else (pose.machine_paths(paths) if pose else paths)
        plot_paths, piece_reentries, over = _travel_paths(machine_paths, travel)
        if metadata.get("pen_runs") and plot_paths:
            if over["ok"] and len(plot_paths) == len(paths):
                metadata["plot_runs"] = metadata["pen_runs"]
            else:
                start = 0
                plot_runs = []
                for color, count in metadata["pen_runs"]:
                    clipped, _, _ = _travel_paths(machine_paths[start:start+count], travel)
                    if clipped:
                        plot_runs.append([color, len(clipped)])
                    start += count
                metadata["plot_runs"] = plot_runs
        if not over["ok"] and area_name not in offenders:
            offenders.append(area_name)
        spiral = (
            (art.kind == "photo" and art.members[0].photo_options.get("style") == "spiral") or
            (art.kind == "text" and art.members[0].text_options.get("font") == "Helvetica"
             and art.members[0].text_options.get("hatch") == "spiral")
        )
        if plot_paths and spiral:
            strict_order = True
        if optimize and len(plot_paths)>1 and not (spiral or piece_reentries):
            reorderable.append((len(reachable),len(reachable)+len(plot_paths)))
        pieces.append({
            **metadata,
            "artwork": art.id,
            "name": art.name,
            "area": art.area,
            "area_name": area_name,
            "quad": [list(p) for p in quad],
            "fit": result.to_dict(),
            "polylines": round_polylines(paths, travel=travel),
            "plot_path_count": len(plot_paths),
            "effect_quad": effect_frame(art, result, quad),
            "placement_bounds": bbox(result.polylines),
            "in_bounds": over["ok"],
        })
        if reachable and plot_paths:
            reentries.add(len(reachable))
        reentries.update(len(reachable) + i for i in piece_reentries)
        reachable.extend(plot_paths)
        outside.extend(over["segments"])
        overflow = max(overflow, over["overflow_in"])

    if optimize:
        home = (0., 0.)
        before = route_order.travel(reachable, home, home)
        for lo, hi in reorderable:
            start = reachable[lo-1][-1] if lo else home
            end = reachable[hi][0] if hi<len(reachable) else home
            reachable[lo:hi] = route_order.shortest_order(reachable[lo:hi], start, end)
        after = route_order.travel(reachable, home, home)
        strict_order = True
    if strict_order:
        plot_options = {**(plot_options or {}), "reordering":4}
    plan, svg = _plot_output(reachable, reentries, travel, plot_options, want_estimate)
    if effect_errors:
        plan["effect_errors"] = effect_errors
        plan["estimate"] = None
    if optimize:
        plan["optimization"] = {"before_in":before,"after_in":after}
    if strict_order:
        plan["strict_order"] = True
    plan.update({
        "pieces": pieces,
        "bounds": {
            "ok": not offenders,
            "overflow_in": overflow,
            "segments": round_polylines(outside),
            "areas": offenders,
        },
    })
    return plan, svg
