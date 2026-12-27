"""Artwork: importing it, naming it, merging it, and placing it in an area."""
from __future__ import annotations

from pathlib import Path
from copy import copy, deepcopy
from typing import Dict, List, Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from pydantic import BaseModel

from ._common import allow_parked, guard, no_plot_running, project_state, state
from ._resize import ResizeReq, check_base, scaled
from .. import __version__, generators, script_preview
from ..artwork import GEN, Artwork, ArtworkError, Import, parse_svg
from ..crop import Crop
from ..geometry import bbox
from ..planning import canvas_piece, effect_paths, place_artwork, round_polylines
from ..placement import check_bounds
from ..areas import express_within, project_into, validate_quad


def source_geometry(project, aid, member=None):
    art = project.artworks.get(aid)
    if member:
        found = next((m for m in art.members if m.id == member), None)
        if found is None:
            raise ArtworkError(f"no file {member!r} in {art.name!r}")
        polylines, crop = found.polylines, found.crop
        name = found.name
    else:
        polylines, crop = art.assembled, art.crop
        name = art.name
    box = bbox(polylines)
    if box is None:
        return {"loaded": False}
    return {
        "loaded": True,
        "id": art.id,
        "member": member,
        "name": name,
        "kind": art.kind,
        "croppable": art.croppable,
        # The origin matters: an SVG is not translated to zero when
        # parsed, so handles drawn from the size alone would land in the
        # wrong place.
        "box": list(box),
        "crop": (crop or Crop.from_box(box)).to_dict(),
        "cropped": crop is not None,
        "polylines": round_polylines(polylines),
        "members": [{"id": m.id, "name": m.name,
                     "cropped": m.crop is not None} for m in art.members],
    }



class PathReq(BaseModel):
    path: str


class TextReq(BaseModel):
    text: Optional[str] = None
    path: Optional[str] = None
    name: Optional[str] = None
    options: Dict = {}


class GenReq(BaseModel):
    generator: str
    name: Optional[str] = None
    params: Dict = {}


class GenUpdateReq(BaseModel):
    params: Dict = {}
    generator: Optional[str] = None      # swap which generator drives this piece
    replace: bool = False                # False merges into what is already set


class GenPreviewReq(BaseModel):
    params: Dict = {}
    generator: Optional[str] = None


class RenameReq(BaseModel):
    name: str


class AreaReq(BaseModel):
    area: Optional[str] = None


class MergeReq(BaseModel):
    ids: List[str]
    name: Optional[str] = None


class OrderReq(BaseModel):
    ids: List[str]


class EnabledReq(BaseModel):
    enabled: bool


class CropReq(BaseModel):
    # Keyed by corner name: under stretch the names carry the mapping - crop TL
    # lands on the drawing area's TL - so they are not just four positions.
    corners: Dict
    member: Optional[str] = None      # crop one file inside a merge instead


class HandoffReq(BaseModel):
    source_project_id: str
    sheet_id: str
    name: str
    units: str = "mm"
    width: float
    height: float
    svg: str
    mapping_mode: str = "physical"
    operation_groups: Dict = {}


def register(app: FastAPI) -> None:

    def project():
        return state().project

    def save() -> Dict:
        state().touch()
        return project_state()

    def defaults() -> Dict:
        """Placement for a newly imported piece.

        The settings are a starting point only. Once an artwork exists it owns
        its own placement outright, so changing one piece never quietly moves
        another.
        """
        s = state().settings
        return {"fit_mode": s.fit_mode, "align": s.align, "margin": s.margin,
                "rotate_deg": 0.0}

    def import_target(area, project_slug):
        p = project()
        if project_slug is not None and project_slug != p.slug:
            raise HTTPException(409, "The active project changed.")
        if area is not None:
            p.areas.get(area)
        return area or p.selected_area

    def place_in_selected(art, area=None) -> None:
        """A new piece lands in whichever area is being worked on."""
        p = project()
        target = area or p.selected_area
        if art.area is None and target:
            p.artworks.assign(art.id, target)
        p.select_artwork(art.id)

    # --- listing ---

    @app.get("/api/artwork")
    async def list_artwork():
        return project_state()

    @app.post("/api/artwork/{aid}/select")
    async def select(aid: str):
        return guard(lambda: (project().select_artwork(aid), project_state())[1])

    # --- importing ---

    def add_svg(data: str, name: str, area, project_slug) -> Dict:
        def go():
            target = import_target(area, project_slug)
            art = project().import_svg(data, name, defaults())
            place_in_selected(art, target)
            return save()

        return guard(go)

    @app.post("/api/artwork/svg")
    async def import_svg(req: PathReq, area: Optional[str] = None, project_slug: Optional[str] = None):
        p = Path(req.path).expanduser()
        if not p.exists():
            raise HTTPException(status_code=404, detail=f"no such file: {p}")
        return add_svg(p.read_text(encoding="utf-8", errors="replace"), p.name, area, project_slug)

    @app.post("/api/artwork/svg/upload")
    async def upload_svg(file: UploadFile = File(...), area: Optional[str] = None, project_slug: Optional[str] = None):
        data = (await file.read()).decode("utf-8", errors="replace")
        return add_svg(data, file.filename or "uploaded.svg", area, project_slug)

    @app.get("/api/integration/capabilities")
    async def integration_capabilities():
        return {
            "name": "Poiesis",
            "version": __version__,
            "handoff": "tmesis/1",
            "features": ["svg-upsert", "physical-coordinates", "mapped-rectangle",
                         "operation-groups", "manual-plot-confirmation", "editable-composition-v1", "tiled-plot-v1", "visual-graph-v1"],
            "tiled_plot": {
                "preview": "/api/projects/{slug}/tiled/preview",
                "inspect_create": "/api/projects/{slug}/tiled",
                "action": "/api/projects/{slug}/tiled/action",
                "review_point": "/api/projects/{slug}/tiled/review-point",
                "exact_paths": "/api/projects/{slug}/tiled/batch",
                "actions": ["anchor","capture","jog","approach","check","run","stop","next","realign","reuse_pose",
                            "use_landmarks","recover","discard"],
                "schema": "/openapi.json",
                "units": {"canvas":"in","machine":"in","tolerance":"mm","angle":"degrees"},
            },
            "composition": {
                "version": 1,
                "schema": "/api/integration/composition/schema",
                "collections": {"catalog":"/api/collections","save":"/api/projects/{slug}/collections",
                                "replace":"/api/projects/{slug}/collections/{key}","place":"/api/projects/{slug}/collections/{key}/place",
                                "rename_delete":"/api/collections/{key}"},
                "layouts": {"catalog":"/api/layouts","prepare":"/api/projects/{slug}/layouts/prepare","save":"/api/projects/{slug}/layouts/save"},
                "projects": "/api/projects",
                "create_project": "/api/projects/{slug}",
                "programs": "/api/projects/{slug}/composition/programs",
                "graph_programs": {"library":"/api/graph-programs","latest":"/api/graph-programs/{id}","placement_component":"placed_program"},
                "visual_graph": {"components":"/api/visual-graph/components", "read":"/api/projects/{slug}/visual-graph",
                                 "preview":"/api/projects/{slug}/visual-graph/preview"},
                "install_program": {"method": "PUT", "path": "/api/projects/{slug}/composition/programs/{gid}",
                                    "json": {"source": "UTF-8 Python source"}, "max_bytes": 256000,
                                    "starter": "/api/programs/starter", "guide": "/api/programs/guide"},
                "inspect": "/api/projects/{slug}/composition",
                "geometry": "/api/projects/{slug}/composition/geometry/{artwork}",
                "preview": "/api/projects/{slug}/composition/preview",
                "apply": "/api/projects/{slug}/composition/apply",
                "units": ["mm", "cm", "in", "norm"],
                "history": ["undo", "redo"],
                "sources": ["svg", "text", "program", "photo", "cad"],
            },
        }

    @app.get("/api/integration/composition/schema")
    async def composition_schema():
        from ..composition import CompositionManifest
        return CompositionManifest.model_json_schema()

    @app.post("/api/integration/tmesis/upsert")
    async def upsert_tmesis_sheet(req: HandoffReq):
        """Create or replace one linked Tmesis sheet without duplicating it."""
        no_plot_running()

        def go():
            p = project()
            linked = next((art for art in p.artworks.items.values()
                           if art.members and
                           art.members[0].detail.get("source_project_id") == req.source_project_id and
                           art.members[0].detail.get("sheet_id") == req.sheet_id), None)
            detail = {
                "source_project_id": req.source_project_id,
                "sheet_id": req.sheet_id,
                "units": req.units,
                "physical_size": [req.width, req.height],
                "mapping_mode": req.mapping_mode,
                "operation_groups": req.operation_groups,
                "physical_coordinates": req.mapping_mode == "physical",
            }
            if linked is None:
                linked = p.import_svg(req.svg, req.name, defaults())
                linked.members[0].detail.update(detail)
                place_in_selected(linked)
                created = True
            else:
                old_member = linked.members[0]
                replacement = parse_svg(req.svg, req.name)
                replacement.id = old_member.id
                replacement.asset = old_member.asset
                replacement.detail.update(detail)
                if replacement.asset:
                    p.assets_dir.mkdir(parents=True, exist_ok=True)
                    (p.assets_dir / replacement.asset).write_text(req.svg, encoding="utf-8")
                linked.members = [replacement]
                linked.name = req.name
                linked.invalidate()
                p.select_artwork(linked.id)
                created = False
            result = save()
            result["handoff"] = {"artwork_id": linked.id, "created": created,
                                 "sheet_id": req.sheet_id}
            return result

        return guard(go)

    @app.post("/api/artwork/text")
    async def import_text(req: TextReq, area: Optional[str] = None, project_slug: Optional[str] = None):
        if req.path:
            f = Path(req.path).expanduser()
            if not f.exists():
                raise HTTPException(status_code=404, detail=f"no such file: {f}")
            raw, name = f.read_text(encoding="utf-8", errors="replace"), f.name
        elif req.text is not None:
            raw, name = req.text, req.name or "typed text"
        else:
            raise HTTPException(status_code=400, detail="give either text or a path")

        def go():
            target = import_target(area, project_slug)
            art = project().import_text(raw, name, req.options, defaults())
            place_in_selected(art, target)
            return save()

        return guard(go)

    @app.post("/api/artwork/text/upload")
    async def upload_text(file: UploadFile = File(...)):
        raw = (await file.read()).decode("utf-8", errors="replace")

        def go():
            art = project().import_text(raw, file.filename or "uploaded.txt",
                                        {}, defaults())
            place_in_selected(art)
            return save()

        return guard(go)

    @app.put("/api/artwork/{aid}/text")
    async def retype(aid: str, req: TextReq, canvas_preview: bool = False):
        allow_parked(artworks=[aid])
        """Re-set an existing text artwork, keeping its placement and area."""
        def go():
            p = project()
            art = p.artworks.get(aid)
            if art.kind != "text":
                raise ArtworkError(f"{art.name!r} is not text")
            member = copy(art.members[0])
            member.text_options = {**member.text_options, **(req.options or {})}
            if req.text is not None:
                member.raw_text = req.text
            p._lay_out_text(member)
            art.members[0] = member
            art.invalidate()
            quad, _ = area_for(art) if canvas_preview else (None, None)
            piece = None
            data = save()
            if quad and art.clipped:
                try:
                    effective = script_preview.effective_artworks(p).get(aid, art)
                except ValueError:
                    # The authored edit was saved. The full plan reports the
                    # script error without publishing a misleading partial path.
                    return data
                piece = canvas_piece(effective, quad, p.path, p.areas, state().settings.travel)
            if piece is not None:
                data["canvas_piece"] = piece
            return data

        return guard(go)

    # --- generated artwork ---

    def area_for(art):
        """The quad an artwork is drawn into, when it is placed in one yet."""
        p = project()
        if not art.area or art.area not in p.areas:
            return None, None
        quad, _ = p.areas.try_resolve(art.area)
        return quad, p.areas.get(art.area).name

    @app.post("/api/artwork/generated")
    async def add_generated(req: GenReq, area: Optional[str] = None, project_slug: Optional[str] = None):
        """Run a generator and add what it drew as a new piece of artwork."""
        def go():
            p = project()
            quad, area_name = None, None
            target = import_target(area, project_slug)
            if target:
                quad, _ = p.areas.try_resolve(target)
                area_name = p.areas.get(target).name
            rec = generators.get(req.generator, p.path)
            art = p.import_generated(req.generator, req.name or rec.name,
                                     req.params, defaults(), quad, area_name, p.areas.outline_uv(target), p.areas.seams(target))
            place_in_selected(art, target)
            return save()

        return guard(go)

    @app.put("/api/artwork/{aid}/generator")
    async def regenerate(aid: str, req: GenUpdateReq):
        allow_parked(artworks=[aid])
        """Re-run a generated artwork with new settings, keeping where it sits."""
        def go():
            p = project()
            art = p.artworks.get(aid)
            if art.kind != GEN:
                raise ArtworkError(f"{art.name!r} is not generated")
            m = art.members[0]
            if req.generator and req.generator != m.generator:
                # A different generator means a different schema, so its own
                # defaults are a better start than the old one's values.
                m.generator = req.generator
                m.gen_params = {}
            if req.replace:
                m.gen_params = dict(req.params)
            else:
                m.gen_params.update(req.params or {})
            quad, area_name = area_for(art)
            q, outline, seams = art.fitting_space(quad, p.areas.outline_uv(art.area), p.areas.seams(art.area))
            p._render_generated(m, q, area_name, outline, seams)
            art.invalidate()
            return save()

        return guard(go)

    @app.post("/api/artwork/{aid}/generator/preview")
    async def preview_generated(aid: str, req: GenPreviewReq):
        """Draw settings that have not been committed, and change nothing.

        This is what makes a generator's inputs live. It never saves and never
        runs the motion planner, so it is cheap enough to call while a slider is
        moving - and because it renders a throwaway copy, `POST /api/plan` could
        not do the job: the plan can only ever draw what has been committed.

        A generator that raises for the value being dragged through is a state,
        not an event, so this answers 200 with the message rather than 400: a
        toast per keystroke would strobe.
        """
        p = project()
        art = guard(lambda: p.artworks.get(aid))
        if art.kind != GEN:
            raise HTTPException(status_code=400,
                                detail=f"{art.name!r} is not generated")
        stored = art.members[0]
        quad, area_name = area_for(art)
        gid = req.generator or stored.generator or ""
        try:
            q, outline, seams = art.fitting_space(quad, p.areas.outline_uv(art.area), p.areas.seams(art.area))
            res = generators.render(gid, req.params, project_path=p.path,
                                    quad=q, area_name=area_name, boundary_uv=outline, seams=seams)
        except ArtworkError as exc:
            return {"ok": False, "error": str(exc), "polylines": [],
                    "path_count": 0, "space": art.space, "box": None,
                    "in_bounds": True}

        # Place the throwaway through the very same path the real plan uses, so
        # what is drawn while dragging is what comes out when it is let go.
        ghost = Artwork(id=art.id, name=art.name, area=art.area,
                        fit_mode=art.fit_mode, align=art.align,
                        margin=art.margin, rotate_deg=art.rotate_deg,
                        canvas_frame=art.canvas_frame, effects=art.effects, reference=art.reference,
                        crop=art.crop if res.detail["space"] != "area-local" else None)
        member = Import(id=stored.id, name=stored.name, kind=GEN,
                        generator=gid, gen_params=res.params,
                        detail=res.detail)
        member.polylines = res.polylines
        ghost.members = [member]
        if quad is None:
            # Nowhere to place it yet: hand back its own coordinates, which is
            # all there is to say.
            polylines, in_bounds = res.polylines, True
        else:
            placed = place_artwork(ghost, quad, p.path, p.areas.outline_uv(art.area), p.areas.seams(art.area))
            polylines = guard(effect_paths, ghost, placed, quad, p.areas)
            in_bounds = check_bounds(p.plotter_pose.machine_paths(polylines), travel=state().settings.travel)["ok"]
        return {
            "ok": True,
            "error": None,
            **({"pen_runs":res.detail["pen_runs"]} if res.detail.get("pen_runs") and len(res.polylines)==len(polylines) else {}),
            "space": res.detail["space"],
            "path_count": len(polylines),
            "polylines": round_polylines(polylines),
            "box": list(bbox(polylines) or ()) or None,
            "in_bounds": in_bounds,
            "placed": quad is not None,
            "reset_params": res.detail["reset_params"],
        }

    # --- naming, ordering, placing ---

    @app.put("/api/artwork/{aid}/name")
    async def rename(aid: str, req: RenameReq):
        allow_parked(artworks=[aid])
        return guard(lambda: (project().artworks.rename(aid, req.name), save())[1])

    @app.put("/api/artwork/{aid}/area")
    async def set_area(aid: str, req: AreaReq):
        allow_parked(artworks=[aid])
        def go():
            p = project()
            if req.area is not None and req.area not in p.areas:
                raise ArtworkError(f"no drawing area {req.area!r}")
            p.artworks.assign(aid, req.area)
            art = p.artworks.get(aid)
            if art.kind == GEN and art.members:
                # An area-local piece is drawn against its area's inches, so it
                # is redrawn the moment it is placed rather than at the next
                # plan - the readout would otherwise show a placeholder size.
                quad, area_name = area_for(art)
                try:
                    q, outline, seams = art.fitting_space(quad, p.areas.outline_uv(art.area), p.areas.seams(art.area))
                    p._render_generated(art.members[0], q, area_name, outline, seams)
                    art.invalidate()
                except ArtworkError as exc:
                    art.members[0].detail["error"] = str(exc)
            return save()

        return guard(go)

    @app.put("/api/artwork/{aid}/placement")
    async def set_placement(aid: str, data: Dict):
        allow_parked(artworks=[aid])
        def go():
            art = project().artworks.get(aid)
            # Choosing a fitting mode is an explicit return to automatic size.
            # Alignment, rotation and margins remain editable within the frame.
            values = dict(data)
            if "fit_mode" in values:
                values.setdefault("canvas_frame", None)
            art.set_placement(values)
            return save()
        return guard(go)

    @app.put("/api/artwork/{aid}/resize")
    async def resize_artwork(aid: str, req: ResizeReq):
        allow_parked(artworks=[aid])
        def go():
            p = deepcopy(project())
            art = p.artworks.get(aid)
            if not art.area and not art.root_placed:
                raise ArtworkError("place this plot on paper or in a region before resizing it")
            quad = p.areas.resolve_checked(art.area) if art.area else ((0,0),(1,0),(1,1),(0,1))
            placed = place_artwork(art, quad, p.path, p.areas.outline_uv(art.area), p.areas.seams(art.area))
            before = bbox(placed.polylines)
            if before is None:
                raise ArtworkError("this plot has no geometry to resize")
            check_base(before, req.base)
            if req.reset:
                art.canvas_frame = None
            else:
                frame = project_into(quad, art.canvas_frame) if art.canvas_frame is not None else quad
                target = scaled(frame, req)
                why = validate_quad(target)
                if why:
                    raise ArtworkError(why)
                old_size = (before[2] - before[0], before[3] - before[1])
                if any(size > 1e-8 and size * scale < .01
                       for size, scale in zip(old_size, req.scale)):
                    raise ArtworkError("the resized plot is too small; keep each side at least 0.01 in")
                art.canvas_frame = express_within(quad, target)
            try:
                p.save()
            except OSError as exc:
                raise ArtworkError(f"could not save this change: {exc}") from exc
            state().set_project(p)
            return project_state()
        return guard(go)

    @app.put("/api/artwork/{aid}/enabled")
    async def set_enabled(aid: str, req: EnabledReq):
        allow_parked(artworks=[aid])
        def go():
            project().artworks.get(aid).enabled = req.enabled
            return save()

        return guard(go)

    @app.put("/api/artwork/order")
    async def reorder(req: OrderReq):
        return guard(lambda: (project().artworks.reorder(req.ids), save())[1])

    @app.delete("/api/artwork/{aid}")
    async def delete(aid: str):
        allow_parked(artworks=[aid])

        def go():
            state().last_plan = None
            project().delete_artwork(aid)
            return save()

        return guard(go)

    # --- merging ---

    @app.post("/api/artwork/merge")
    async def merge(req: MergeReq):
        def go():
            p = project()
            art = p.artworks.merge(req.ids, req.name)
            p.select_artwork(art.id)
            return save()

        return guard(go)

    @app.post("/api/artwork/{aid}/split")
    async def split(aid: str):
        allow_parked(artworks=[aid])
        def go():
            p = project()
            parts = p.artworks.split(aid)
            # Splitting can recycle the old container ID for one of the sources.
            p.composition_refs = {key: target for key, target in p.composition_refs.items()
                                  if target != {"kind": "artwork", "id": aid}}
            p.select_artwork(parts[0].id)
            return save()

        return guard(go)

    # --- the crop editor ---

    @app.get("/api/artwork/{aid}/geometry")
    async def geometry(aid: str, member: Optional[str] = None):
        """The artwork in its own space - the only route that hands that out.

        Plans carry plotter coordinates, already fitted; the crop editor needs
        the drawing as its own file describes it, uncropped, so it can show what
        is being cut away.

        A merged piece has two crops that mean different things, and `member`
        picks which one is being edited. Without it this is the assembly: every
        file's contribution, each already clipped by its own crop, framed as a
        whole. With it, this is that one file alone and uncropped - anything
        else would start the editor from the wrong quad and show the wrong ink.
        """
        return guard(source_geometry, project(), aid, member)

    @app.put("/api/artwork/{aid}/crop")
    async def put_crop(aid: str, req: CropReq):
        allow_parked(artworks=[aid])
        def go():
            art = project().artworks.get(aid)
            crop = Crop.from_dict(req.corners)
            if req.member:
                member = next((m for m in art.members if m.id == req.member), None)
                if member is None:
                    raise ArtworkError(f"no file {req.member!r} in {art.name!r}")
                member.crop = crop
                art.invalidate()
            else:
                art.set_crop(crop)
            return save()

        return guard(go)

    @app.post("/api/artwork/{aid}/crop/reset")
    async def reset_crop(aid: str, member: Optional[str] = None):
        allow_parked(artworks=[aid])
        def go():
            art = project().artworks.get(aid)
            if member:
                found = next((m for m in art.members if m.id == member), None)
                if found is None:
                    raise ArtworkError(f"no file {member!r} in {art.name!r}")
                found.crop = None
                art.invalidate()
            else:
                art.set_crop(None)
            return save()

        return guard(go)
