"""The application object, and the app that serves it.

State is one process-global `App`: a single-user tool on localhost, with the
browser and the plotter both talking to the same thing. The routes live in
`poiesis.routes`; all this owns is what they act on.
"""
from __future__ import annotations

from threading import RLock
from typing import Dict, Optional
from uuid import uuid4

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from . import store
from .history import History
from .device import AxiDrawSession
from .project import Project
from .settings import PROFILE_DIR, Settings

# Where a pre-projects calibration would have been left. Read once, if it is
# there at all, when the first project is created - its corners become an
# ordinary drawing area and it is never written again.
LEGACY_CORNERS_PATH = PROFILE_DIR / "calibration.json"


class App:
    def __init__(self, mock: bool = False) -> None:
        self.settings = Settings.load()
        self.device = AxiDrawSession(mock=mock, settings=self.settings)
        self.project = store.open_or_create(legacy_corners=LEGACY_CORNERS_PATH)
        self.history = History()
        self.history.record(self.project)
        # A tiled batch owns its project directory through its final journal
        # write, including the window after the motor worker becomes idle.
        self.project_lifecycle_lock = RLock()
        self.tiled_runs = set()
        self.session_id = uuid4().hex
        self.project_revision = 0
        self.composition_epoch = 0
        self.parked_cache = None
        self.last_plan: Optional[Dict] = None

    def document_version(self) -> Dict:
        """Identify the active document and committed external composition updates."""
        return {"session": self.session_id, "project": self.project.slug,
                "composition": self.composition_epoch, "revision": self.project_revision}

    def set_project(self, project: Project, *, history_direction=None) -> Project:
        """Open a different project. Anything planned belonged to the old one."""
        self.history.record(project, history_direction)
        self.project = project
        self.project_revision += 1
        self.last_plan = None
        return project

    def touch(self) -> None:
        """Record a change. The project file is the record, so write it.

        Saving on every edit rather than on a Save button is the right default
        for a tool you use with one hand on the plotter: a project is a place
        you work, not a document you might lose. Explicit Save exists anyway,
        for the reassurance.
        """
        self.project_revision += 1
        self.last_plan = None
        self.save_project()

    def save_project(self) -> None:
        try:
            self.project.save()
            self.history.record(self.project)
        except OSError:
            # A project that cannot be written is worth knowing about, but not
            # worth failing the edit that was already made in memory.
            pass


STATE: Optional["App"] = None   # created by create_app()


def create_app(mock: bool = False, exit_with_browser: bool = False) -> FastAPI:
    global STATE
    STATE = App(mock=mock)
    app = FastAPI(title="Poiesis", docs_url=None, redoc_url=None)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://localhost:5187", "http://127.0.0.1:5187"],
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "OPTIONS"],
        allow_headers=["content-type"],
    )

    from .routes import register_all
    register_all(app, exit_with_browser=exit_with_browser)
    return app
