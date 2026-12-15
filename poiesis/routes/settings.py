"""Machine settings, and the Hershey faces text can be set in.

Settings describe the plotter in front of you, not the drawing, so they live
across every project rather than inside one.
"""
from __future__ import annotations

from dataclasses import replace
from typing import Dict

from fastapi import FastAPI

from ._common import busy, state
from .. import hershey
from ..device import DeviceError


def register(app: FastAPI) -> None:

    @app.get("/api/settings")
    async def get_settings():
        return state().settings.to_dict()

    @app.put("/api/settings")
    async def put_settings(data: Dict):
        st = state()
        previous_travel = st.settings.travel
        updated = replace(st.settings).update(data)
        updated.save()
        st.settings = updated
        # Travel follows the model, and an area that was reachable may not be
        # any more. Areas are not rescaled to match - a sheet of paper does not
        # grow because you told the app you own a bigger plotter - so the honest
        # thing is to say which ones now fall outside.
        travel = st.settings.travel
        if travel != previous_travel:
            st.last_plan = None
        unreachable = []
        for area in st.project.areas.ordered():
            quad, _ = st.project.areas.try_resolve(area.id)
            if not quad:
                continue
            if any(x < -1e-6 or y < -1e-6 or x > travel[0] + 1e-6 or y > travel[1] + 1e-6
                   for x, y in quad):
                unreachable.append(area.name)
        out = st.settings.to_dict()
        out["unreachable_areas"] = unreachable
        try:
            if set(data) != {"stroke_width_mm"}:
                st.device.refresh_settings(updated)
        except DeviceError as exc:
            # The settings are saved and will apply on the next connect; a USB
            # hiccup here should not lose them or fail the request.
            raise busy(exc)
        return out

    @app.get("/api/fonts")
    async def fonts():
        return {"fonts": hershey.available(), "default": hershey.DEFAULT_FONT}
