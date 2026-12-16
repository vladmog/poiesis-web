"""Projects: keeping a piece of work, coming back to it, and copying it."""
from __future__ import annotations

from typing import Optional

from fastapi import FastAPI, HTTPException, Request, Response
from .. import project_zip
from pydantic import BaseModel, ConfigDict

from ._common import guard, no_plot_running, project_state, state
from .. import canvas_bounds, store


class NameReq(BaseModel):
    name: str = "Untitled"


class NewProjectReq(NameReq):
    starter_paper: bool = True


class BackgroundProjectReq(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str | None = None


class SlugReq(BaseModel):
    slug: str
    name: Optional[str] = None


def register(app: FastAPI) -> None:

    def change_project(fn, *, allow_regular_plot=False):
        st = state()
        # Project handlers execute on the event loop. A worker may be
        # preparing or saving a large batch, so decline instead of waiting.
        if not st.project_lifecycle_lock.acquire(blocking=False):
            raise HTTPException(409, "A tiled plot operation is in progress. Try again.")
        try:
            if st.tiled_runs:
                raise HTTPException(409, "Finish the current tiled run before changing projects.")
            if not allow_regular_plot:
                no_plot_running()
            return guard(fn)
        finally:
            st.project_lifecycle_lock.release()

    def opening_state():
        data = project_state()
        entry = canvas_bounds.opening(state().project, data["travel"])
        data["project"]["drawing_bounds"] = entry["box"] if entry else None
        if entry and entry.get("stroke_mm") == state().settings.stroke_width_mm and entry.get("ink"):
            data["project"]["opening_ink"] = entry["ink"]
        return data

    @app.get("/api/project")
    async def current():
        return opening_state()

    @app.get("/api/projects")
    async def listing():
        return {"projects": store.list_projects(),
                "current": state().project.slug}

    @app.put("/api/projects/{slug}")
    async def ensure(slug: str, req: BackgroundProjectReq | None = None):
        """Create a background project or return the existing slug."""
        try:
            created = guard(store.ensure_project, slug, req.name if req else None)
        except FileExistsError as exc:
            raise HTTPException(409, detail=str(exc)) from exc
        except OSError as exc:
            raise HTTPException(500, detail="Could not create the project on disk.") from exc
        return {"slug": slug, "created": created}

    @app.get("/api/project/export")
    async def export_zip(slug: str):
        project = state().project
        if slug != project.slug:
            raise HTTPException(409, "The open project changed. Refresh before exporting.")
        return Response(guard(project_zip.pack, project), media_type="application/zip", headers={
            "Content-Disposition": f'attachment; filename="{project.slug}.poiesis.zip"',
            "Cache-Control": "no-store",
        })

    @app.post("/api/projects/import")
    async def import_zip(request: Request):
        if request.headers.get("content-type") != "application/zip":
            raise HTTPException(415, "Choose a Poiesis project ZIP.")
        data = bytearray()
        async for chunk in request.stream():
            if len(data) + len(chunk) > project_zip.MAX_BYTES:
                raise HTTPException(413, "Project ZIP exceeds 256 MiB.")
            data.extend(chunk)

        def go():
            st = state()
            st.save_project()
            previous = st.project
            try:
                with project_zip.unpack(data, request.headers.get("x-poiesis-trust"),
                                        request.headers.get("x-poiesis-decision")) as (project, backup):
                    st.set_project(project)
                    result = opening_state()
                    if backup:
                        st.history.forget(st.history.project_key(backup))
                    return result
            except project_zip.NameConflict as exc:
                raise HTTPException(409, detail=exc.detail) from exc
            except project_zip.NeedsTrust as exc:
                raise HTTPException(409, detail={"trust": str(exc)}) from exc
            except Exception:
                if st.project is not previous:
                    st.set_project(previous)
                raise

        return change_project(go)

    @app.post("/api/project/save")
    async def save_now():
        state().save_project()
        return project_state()

    @app.post("/api/projects/new")
    async def create(req: NewProjectReq):
        def go():
            st = state()
            st.save_project()
            st.set_project(store.create(req.name, starter_paper=req.starter_paper))
            return opening_state()

        return change_project(go)

    @app.post("/api/projects/open")
    async def open_one(req: SlugReq):
        def go():
            st = state()
            st.save_project()
            st.set_project(store.open_project(req.slug))
            return opening_state()

        return change_project(go)

    @app.post("/api/projects/duplicate")
    async def duplicate(req: SlugReq):
        """Copy a project whole and switch to the copy."""
        def go():
            st = state()
            st.save_project()
            st.set_project(store.duplicate(req.slug, req.name))
            return opening_state()

        return change_project(go)

    @app.put("/api/project/name")
    async def rename(req: NameReq):
        def go():
            st = state()
            st.save_project()
            st.set_project(store.rename(st.project.slug, req.name))
            return opening_state()

        return change_project(go, allow_regular_plot=True)

    @app.post("/api/projects/delete")
    async def delete(req: SlugReq):
        def go():
            st = state()
            key = st.history.project_key(store.projects_dir() / req.slug) if store.exists(req.slug) else None
            store.delete(req.slug)
            st.history.forget(key)
            if req.slug == st.project.slug:
                # Never leave the app with nothing open.
                st.set_project(store.open_or_create())
            return opening_state()

        return change_project(go)
