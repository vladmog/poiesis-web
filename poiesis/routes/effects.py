"""Edit the ordered stack attached to a drawing, region or sheet."""
from copy import copy
from typing import Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from ..effects import validate_stack
from ._common import allow_parked, guard, project_state, state


class StackRequest(BaseModel):
    effects: list[dict]
    previous: Optional[list[dict]] = None
    project: Optional[str] = None


def register(app: FastAPI) -> None:
    @app.put("/api/effects/{kind}/{owner_id}")
    async def replace_stack(kind: str, owner_id: str, request: StackRequest):
        allow_parked(areas=[owner_id] if kind=="area" else [], artworks=[owner_id] if kind=="artwork" else [])
        project = state().project
        if request.project is not None and request.project != project.slug:
            raise HTTPException(409, "the active project changed")
        if kind == "area":
            owner = guard(project.areas.get, owner_id)
        elif kind == "artwork":
            owner = guard(project.artworks.get, owner_id)
        else:
            raise HTTPException(400, "choose an area or artwork for the effects")
        proposed = guard(validate_stack, request.effects)
        if owner.effects == proposed:
            return project_state()
        if request.previous is not None and guard(validate_stack, request.previous) != owner.effects:
            raise HTTPException(409, "These effects changed. Reopen the stack and try again.")
        # A plan may already be reading the old stack on a worker thread. Publish
        # this owner only after its complete replacement has reached disk.
        candidate, edited = copy(project), copy(owner)
        edited.effects = proposed
        if kind == "area":
            candidate.areas = copy(project.areas)
            candidate.areas.areas = {**project.areas.areas, owner_id: edited}
        else:
            candidate.artworks = copy(project.artworks)
            candidate.artworks.items = {**project.artworks.items, owner_id: edited}
        try:
            candidate.save()
        except OSError as exc:
            raise HTTPException(500, f"could not save effects: {exc}") from exc
        state().set_project(candidate)
        return project_state()
