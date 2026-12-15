"""Import editable meshes and project a draft camera view into pen paths."""
from copy import copy

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.concurrency import run_in_threadpool

from .. import cad_source
from ..artwork import CAD, ArtworkError
from ._common import (allow_parked,
    active_project, drawing_edit_candidate, guard, no_plot_running, project_state, state,
)


def _edited(project, aid, changes):
    art = copy(project.artworks.get(aid))
    if art.kind != CAD:
        raise ArtworkError("Select a CAD drawing")
    member = copy(art.members[0])
    project.render_cad(member, changes)
    art.members = [member]
    art._cache = {}
    return art


def _save(project, revision, aid=None):
    if aid is None:
        no_plot_running()
    else:
        allow_parked(artworks=[aid])
    if state().project_revision != revision:
        raise HTTPException(409, detail="The project changed while rendering. Try again.")
    try:
        project.save()
    except OSError as exc:
        raise HTTPException(500, detail="Could not save the CAD drawing") from exc
    state().set_project(project)
    return project_state()


def _import(project, data, filename, area, target_faces):
    try:
        return project.import_cad(data, filename, area, target_faces=target_faces)
    except cad_source.NeedsSimplification as exc:
        if target_faces is not None:
            raise
        raise HTTPException(422, detail={
            "code": "needs_simplification", "message": str(exc),
            "source_faces": cad_source.face_count(data, filename),
        }) from exc


def _preview_import(data, filename, target_faces):
    mesh = cad_source.decode(data, filename, target_faces=target_faces)
    options = cad_source.options()
    return {"polylines": cad_source.render(mesh, options), "page": [1, 1],
            "source_faces": mesh.source_faces, "faces": len(mesh.faces),
            "target_faces": target_faces, "options": options}


def register(app: FastAPI):
    @app.post("/api/artwork/cad/import-preview")
    async def import_preview(file: UploadFile = File(...),
                             target_faces: int = Form(..., ge=cad_source.MIN_TARGET_FACES, le=cad_source.MAX_TRIANGLES),
                             project_slug: str | None = Query(None, alias="project")):
        active_project(project_slug)
        data = await file.read(cad_source.MAX_UPLOAD + 1)
        return await run_in_threadpool(guard, _preview_import, data, file.filename or "", target_faces)

    @app.post("/api/artwork/cad/upload")
    async def upload(file: UploadFile = File(...), area: str | None = Form(None),
                     target_faces: int | None = Form(None, ge=cad_source.MIN_TARGET_FACES, le=cad_source.MAX_TRIANGLES),
                     project_slug: str | None = Query(None, alias="project")):
        data = await file.read(cad_source.MAX_UPLOAD + 1)
        no_plot_running()
        revision = state().project_revision
        project = drawing_edit_candidate(active_project(project_slug))
        target = area or project.selected_area
        art = await run_in_threadpool(guard, _import, project, data, file.filename or "", target, target_faces)
        if target:
            project.select_area(target)
        project.select_artwork(art.id)
        try:
            return _save(project, revision)
        except HTTPException:
            (project.assets_dir / art.members[0].asset).unlink(missing_ok=True)
            raise

    @app.post("/api/artwork/{aid}/cad/preview")
    def preview(aid: str, changes: dict, project_slug: str | None = Query(None, alias="project")):
        # Rendering the draft runs in a worker, so orbiting doesn't stall device status.
        art = guard(_edited, active_project(project_slug), aid, changes)
        member = art.members[0]
        return {"polylines": member.polylines, "page": member.page, "options": member.cad_options}

    @app.put("/api/artwork/{aid}/cad")
    async def update(aid: str, changes: dict, project_slug: str | None = Query(None, alias="project")):
        allow_parked(artworks=[aid])
        revision = state().project_revision
        project = drawing_edit_candidate(active_project(project_slug))
        art = await run_in_threadpool(guard, _edited, project, aid, changes)
        project.artworks.items[aid] = art
        return _save(project, revision, aid)
