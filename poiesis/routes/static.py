"""The browser app itself."""
from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"

# Without an explicit Cache-Control, browsers cache heuristically off
# Last-Modified and can serve a stale script for hours without revalidating -
# which looks exactly like a UI change that did not take effect. These files
# come off localhost, so always revalidate; the ETag still makes it a 304 when
# nothing changed.
NO_CACHE = "no-cache, must-revalidate"


class RevalidatingStatic(StaticFiles):
    def file_response(self, *args, **kwargs):
        resp = super().file_response(*args, **kwargs)
        resp.headers["Cache-Control"] = NO_CACHE
        return resp


def register(app: FastAPI) -> None:

    @app.get("/")
    async def index():
        return FileResponse(STATIC_DIR / "index.html",
                            headers={"Cache-Control": NO_CACHE})

    # The host MIME database also uses .stl for certificate trust lists.
    @app.api_route("/static/Poiesis-test-arch.stl", methods=["GET", "HEAD"])
    async def sample_mesh():
        path = STATIC_DIR / "Poiesis-test-arch.stl"
        return FileResponse(path, media_type="model/stl", filename=path.name,
                            headers={"Cache-Control": NO_CACHE})

    app.mount("/static", RevalidatingStatic(directory=STATIC_DIR), name="static")
