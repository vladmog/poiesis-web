"""HTTP routes, one module per thing the user is working with.

Each module exposes `register(app)` and reaches the application through
`poiesis.server.STATE`. Keeping them apart is not ceremony: the route file you
open should be the one named after the panel you are changing.
"""
from __future__ import annotations

from fastapi import FastAPI

from . import (
    areas, artwork, cad, composition, contents, effects, generators, live, machine, photos, plot, projects, settings, static, tiled,
)


def register_all(app: FastAPI, exit_with_browser: bool = False) -> None:
    live.register(app, exit_with_browser=exit_with_browser)
    machine.register(app)
    projects.register(app)
    composition.register(app)
    areas.register(app)
    artwork.register(app)
    photos.register(app)
    cad.register(app)
    effects.register(app)
    contents.register(app)
    generators.register(app)
    plot.register(app)
    tiled.register(app)
    settings.register(app)
    static.register(app)      # last: it mounts a catch-all
