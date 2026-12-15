"""Import original photos, adjust their framing and preview the plotted result."""
from copy import copy
from io import BytesIO
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Query, Response, UploadFile

from .. import photo_source, planning
from ..artwork import PHOTO, ArtworkError
from ..placement import check_bounds
from ._common import allow_parked, active_project, drawing_edit_candidate, guard, no_plot_running, project_state, state


def _photo(project, aid):
    art = project.artworks.get(aid)
    if art.kind != PHOTO:
        raise ArtworkError("Select a photo drawing")
    return art


def _edited(project, aid, changes=None, *, source=None):
    art = copy(_photo(project, aid))
    member = copy(art.members[0])
    member.detail = dict(member.detail)
    if source is not None:
        member.asset, dimensions = source
        member.detail.update(dimensions)
    member.photo_options = photo_source.options(member.photo_options, changes)
    art.members = [member]
    art._cache = {}
    quad = project.areas.try_resolve(art.area)[0] if art.area else None
    photo_source.refresh(art, photo_source.frame_quad(art, quad), project.path)
    return art, quad


def register(app: FastAPI):
    @app.post("/api/artwork/photo/upload")
    async def upload(file: UploadFile = File(...), area: str | None = Form(None),
                     project_slug: str | None = Query(None, alias="project")):
        contents = await file.read(photo_source.MAX_UPLOAD + 1)
        no_plot_running()

        def add():
            project = drawing_edit_candidate(active_project(project_slug))
            target = area or project.selected_area
            art = project.import_photo(contents, Path(file.filename or "Photo").stem or "Photo", target)
            try:
                if target:
                    project.select_area(target)
                project.select_artwork(art.id)
                project.save()
            except OSError as exc:
                (project.assets_dir / art.members[0].asset).unlink(missing_ok=True)
                raise ArtworkError(f"Could not save the photo: {exc}") from exc
            state().set_project(project)
            return project_state()

        return guard(add)

    @app.post("/api/artwork/{aid}/photo/replace")
    async def replace(aid: str, file: UploadFile = File(...), expected_asset: str | None = Form(None),
                      project_slug: str | None = Query(None, alias="project")):
        allow_parked(artworks=[aid])
        contents = await file.read(photo_source.MAX_UPLOAD + 1)
        no_plot_running()

        def save():
            project = drawing_edit_candidate(active_project(project_slug))
            old = _photo(project, aid).members[0]
            if expected_asset is not None and expected_asset != old.asset:
                raise HTTPException(409, detail="The photo changed. Choose the replacement again.")
            try:
                with project.new_photo_asset(contents) as source:
                    art, _ = _edited(project, aid, source=source)
                    project.artworks.items[aid] = art
                    project.save()
            except OSError as exc:
                raise HTTPException(500, detail="Could not save the replacement photo") from exc
            state().set_project(project)
            project._drop_asset(old)
            return project_state()

        return guard(save)

    @app.put("/api/artwork/{aid}/photo")
    async def update(aid: str, changes: dict, project_slug: str | None = Query(None, alias="project")):
        allow_parked(artworks=[aid])

        def save():
            project = drawing_edit_candidate(active_project(project_slug))
            art, _ = _edited(project, aid, changes)
            project.artworks.items[aid] = art
            try:
                project.save()
            except OSError as exc:
                raise HTTPException(500, detail="Could not save photo settings") from exc
            state().set_project(project)
            return project_state()

        return guard(save)

    @app.post("/api/artwork/{aid}/photo/preview")
    async def preview(aid: str, changes: dict, project_slug: str | None = Query(None, alias="project")):
        def draw():
            project = active_project(project_slug)
            art, quad = _edited(project, aid, changes)
            lines = art.members[0].polylines
            if quad is not None:
                result = planning.place_artwork(art, quad, project.path)
                lines = planning.effect_paths(art, result, quad, project.areas)
            return {"ok": True, "placed": quad is not None, "path_count": len(lines),
                    "polylines": planning.round_polylines(lines),
                    "in_bounds": check_bounds(project.plotter_pose.machine_paths(lines), state().settings.travel)["ok"]}
        return guard(draw)

    @app.get("/api/artwork/{aid}/photo/image")
    async def image(aid: str, project_slug: str | None = Query(None, alias="project")):
        project = active_project(project_slug)
        member = guard(_photo, project, aid).members[0]
        path = guard(photo_source.asset_path, project.path, member.asset)
        if not path.is_file():
            raise HTTPException(404, detail="Photo source file is missing")
        picture, _, _ = guard(photo_source.decode, path)
        output = BytesIO()
        picture.save(output, format="PNG")
        return Response(output.getvalue(), media_type="image/png",
                        headers={"Cache-Control": "no-store"})
