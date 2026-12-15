"""Duplicate or delete the explicitly selected Contents items as one batch."""
from fastapi import FastAPI
from pydantic import BaseModel, Field

from .. import contents
from ._common import allow_parked, guard, no_plot_running, project_state, state


class SelectionReq(BaseModel):
    areas: list[str] = Field(default_factory=list)
    artworks: list[str] = Field(default_factory=list)


class DeleteReq(SelectionReq):
    groups: list[str] = Field(default_factory=list)


class VisibilityReq(SelectionReq):
    enabled: bool


def register(app: FastAPI) -> None:
    @app.post("/api/contents/visibility")
    async def visibility(req: VisibilityReq):
        allow_parked(areas=req.areas, artworks=req.artworks)

        def apply():
            contents.set_visibility(state().project, req.areas, req.artworks, req.enabled)
            state().touch()
            return project_state()

        return guard(apply)

    @app.post("/api/contents/duplicate")
    async def duplicate(req: SelectionReq):
        allow_parked(areas=req.areas, artworks=req.artworks)

        def apply():
            artwork_copies = {}
            project, copied = contents.duplicate(state().project, req.areas, req.artworks, artwork_copies=artwork_copies)
            state().set_project(project)
            return {**project_state(), "copied": copied, "artwork_copies": artwork_copies}

        return guard(apply)

    @app.post("/api/contents/delete")
    async def delete(req: DeleteReq):
        if req.groups:
            no_plot_running()
        allow_parked(areas=req.areas, artworks=req.artworks)

        def apply():
            state().set_project(contents.delete(state().project, req.areas, req.artworks, req.groups))
            return project_state()

        return guard(apply)

    @app.post("/api/contents/delete-keep-contents")
    async def delete_keep_contents(req: SelectionReq):
        allow_parked(areas=req.areas, artworks=req.artworks)

        def apply():
            state().set_project(contents.delete_keep_contents(state().project, req.areas, req.artworks))
            return project_state()

        return guard(apply)
