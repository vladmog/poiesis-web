"""The generator library: what is on offer, and moving files between shelves.

These routes are about the library rather than about any one piece of artwork -
adding a generated piece and re-running it live are in `routes.artwork`, next to
their SVG and text siblings.

The listing hands back a library, not the project, exactly as `/api/fonts` does.
Everything that changes the project still answers with `project_state()`, so the
browser's one "replace the world" path is untouched.
"""
from __future__ import annotations

import ast
from tempfile import NamedTemporaryFile
import shutil
from pathlib import Path
from typing import Dict

from fastapi import FastAPI, File, UploadFile, HTTPException
from fastapi.responses import PlainTextResponse
from fastapi.concurrency import run_in_threadpool

from ..files import publish_new_file
from ._common import guard, project_state, state, no_plot_running
from .. import generators
from ..artwork import GEN, ArtworkError


def install_program(project_path, filename, raw, *, allow_retry=False):
    gid = filename.removesuffix(".py")
    if not filename.endswith(".py") or not generators.ID_RE.fullmatch(gid):
        raise HTTPException(400, "Use a .py filename starting with a lowercase letter, then lowercase letters, numbers, or underscores.")
    if len(raw) > 256_000:
        raise HTTPException(400, "A program file must be smaller than 256 KB.")
    try:
        source = raw.decode("utf-8-sig")
        tree = ast.parse(source, filename=filename)
    except (UnicodeError, SyntaxError) as exc:
        raise HTTPException(400, f"Python could not read this file: {exc}") from exc
    if not any(isinstance(n, ast.FunctionDef) and n.name == "generate" for n in tree.body):
        raise HTTPException(400, "The program needs a generate(p, ctx) function.")
    directory = generators.project_dir(project_path)
    if directory.is_symlink():
        raise HTTPException(400, "The project program directory must be local.")
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / filename
    if (generators.shared_dir() / filename).exists():
        raise HTTPException(409, "A shared program already has that filename. Choose a different name.")
    data = source.encode("utf-8")
    # Publish a complete source file without replacing an existing one.
    with NamedTemporaryFile(dir=directory, prefix=".install-", delete=False) as staged:
        tmp = Path(staged.name)
        try:
            staged.write(data)
            staged.flush()
            try:
                publish_new_file(tmp, target)
                installed = True
            except FileExistsError:
                if not (allow_retry and not target.is_symlink() and target.is_file()
                        and target.stat().st_size == len(data) and target.read_bytes() == data):
                    raise HTTPException(409, "A project program already has that filename. Choose a different name.")
                installed = False
        finally:
            tmp.unlink(missing_ok=True)
    return {"ok": True, "id": gid, "name": gid.replace("_", " "), "installed": installed}


def register(app: FastAPI) -> None:

    def project():
        return state().project

    def save() -> Dict:
        state().touch()
        return project_state()

    def redraw_all() -> None:
        """Re-run every generated piece, collecting failures rather than raising.

        One generator that no longer loads must not stop the others being
        redrawn, and the project has a place to say so already.
        """
        p = project()
        notes, redrawn = [], set()
        for art in p.artworks.ordered():
            if art.kind != GEN or not art.members:
                continue
            redrawn.add(art.name)
            m = art.members[0]
            # Project.load reports failures by the source member's name, which
            # can differ after renaming or duplicating the containing plot.
            redrawn.add(m.name)
            quad, area_name = None, None
            if art.area and art.area in p.areas:
                quad, _ = p.areas.try_resolve(art.area)
                area_name = p.areas.get(art.area).name
            try:
                q, outline, seams = art.fitting_space(quad, p.areas.outline_uv(art.area), p.areas.seams(art.area))
                p._render_generated(m, q, area_name, outline, seams)
                m.detail["error"] = None
                art.invalidate()
            except ArtworkError as exc:
                m.detail["error"] = str(exc)
                notes.append(f"{art.name}: {exc}")
        # Anything said about a piece just re-run is now out of date, whoever
        # said it - otherwise reloading twice would report the same fault twice.
        kept = [n for n in p.notes
                if not any(n.startswith(f"{name}: ") for name in redrawn)]
        p.notes = kept + notes

    @app.get("/api/generators")
    async def list_generators():
        """Every generator in reach, with the schema each one declares."""
        return generators.library(project().path)

    @app.post("/api/generators/reload")
    async def reload_generators():
        """Forget every loaded file and redraw everything that came from one.

        A file is re-read on its own whenever it changes, so this is not how an
        edit normally arrives. It is here for the case that cannot notice
        itself: a fitted generator is not re-run at plan time, so after editing
        one, this is what puts the change on the canvas.
        """
        def go():
            generators.reload()
            redraw_all()
            return save()

        return guard(go)

    def _copy(src: Path, dst: Path, overwrite: bool, what: str) -> None:
        if not src.is_file():
            raise ArtworkError(f"there is no {what} generator called {src.stem!r}")
        if dst.exists() and not overwrite:
            raise ArtworkError(
                f"{dst.parent.name}/{dst.name} already exists - "
                "say so explicitly to replace it")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        generators.reload()

    @app.post("/api/generators/{gid}/import")
    async def import_generator(gid: str, overwrite: bool = False):
        """Copy a shared generator into this project, which takes it over.

        A generated artwork stores the bare name, and a project's own copy wins,
        so every piece here follows the local file from this moment - which is
        what "I want to tweak this one for this piece" means.
        """
        def go():
            p = project()
            if not generators.ID_RE.match(gid or ""):
                raise ArtworkError(f"{gid!r} is not a generator name")
            src = generators.shared_dir() / f"{gid}{generators.GEN_SUFFIX}"
            dst = generators.project_dir(p.path) / f"{gid}{generators.GEN_SUFFIX}"
            _copy(src, dst, overwrite, "shared")
            redraw_all()
            return save()

        return guard(go)

    @app.post("/api/generators/{gid}/promote")
    async def promote_generator(gid: str, overwrite: bool = False):
        """Copy a project's generator up into the shared library.

        The refusal to clobber matters more in this direction: the shared
        library is every project's, and overwriting one there reaches work this
        project cannot see.
        """
        def go():
            p = project()
            if not generators.ID_RE.match(gid or ""):
                raise ArtworkError(f"{gid!r} is not a generator name")
            src = generators.project_dir(p.path) / f"{gid}{generators.GEN_SUFFIX}"
            dst = generators.shared_dir() / f"{gid}{generators.GEN_SUFFIX}"
            _copy(src, dst, overwrite, "project")
            return {"ok": True, "id": gid}

        return guard(go)

    @app.get("/api/programs/guide", response_class=PlainTextResponse)
    async def program_guide():
        return (generators.ROOT / "generators" / "README.md").read_text()

    @app.get("/api/programs/starter", response_class=PlainTextResponse)
    async def program_starter():
        return PlainTextResponse(
            (generators.ROOT / "program_starter.py").read_text(),
            headers={"Content-Disposition": 'attachment; filename="my_program.py"'})

    @app.post("/api/programs/upload")
    async def upload_program(file: UploadFile = File(...)):
        no_plot_running()
        filename = file.filename or ""
        raw = await file.read(256_001)
        return install_program(project().path, filename, raw)

    @app.get("/api/programs/{gid}/preview")
    async def program_preview(gid: str):
        no_plot_running()
        def draw():
            result = generators.render(gid, project_path=project().path)
            # Thumbnails are real output, bounded for browser rendering.
            lines = result.polylines
            total = sum(len(line) for line in lines)
            if total > 30_000:
                step = max(2, total // 20_000)
                lines = [line[::step] + ([line[-1]] if line else []) for line in lines]
            return {"polylines": lines[:2000]}
        return await run_in_threadpool(lambda: guard(draw))
