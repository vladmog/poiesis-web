"""Project-scoped, transactional editing for external composition tools."""
from __future__ import annotations

import hashlib
import shutil
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4
from typing import Literal

from fastapi import FastAPI, HTTPException, File, UploadFile, Query
from fastapi.responses import FileResponse, Response
from ..files import publish_new_file
from .. import paper_background
import json
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from ..graph import studio as visual
from .. import element_script, script_preview, variables
from .. import collections, generators, layouts, planning, store
from ..composition import CompositionManifest, Name, Point, compose, edit_contents
from ..photo_source import asset_path
from ..project import PROJECT_FILE, Project
from ._common import allow_parked, area_row, artwork_row, guard, no_plot_running, project_state, state
from .artwork import source_geometry
from .generators import install_program
from .plot import PlanReq, collect_items


class LayoutPlacement(BaseModel):
    net_area: str | None = Field(None, description="Edit guide visibility on an existing folding net by region ID.")
    template: str | None = None
    center: Point = (0, 0)
    parent: str | None = None
    edge_length_in: float = Field(1., gt=0, le=1000, allow_inf_nan=False)
    guides: Literal["none","cut","fold","both"] | None = Field(None, description="Cut and fold guides. Omit on edit to retain their visibility.")
    glue_tabs: bool | None = Field(None, description="Add one tapered glue tab per joining seam. Off on new nets. Omit on edit to retain the current setting.")
    regions: list[str] = Field(default_factory=list)
    name: Name | None = None


class SaveLayout(BaseModel):
    name: Name
    regions: list[str] = Field(min_length=1)
    base_revision: str


class CollectionSelection(BaseModel):
    name: Name
    areas: list[str] = Field(default_factory=list)
    artworks: list[str] = Field(default_factory=list)
    base_revision: str


class CollectionName(BaseModel):
    name: Name


class CollectionPlacement(BaseModel):
    center: Point
    parent: str | None = None
    base_revision: str


class HistoryStep(BaseModel):
    direction: Literal["undo", "redo"]
    session: str
    revision: int

class ProgramInstall(BaseModel):
    source: str = Field(max_length=256_000)


def _target(slug):
    root = store.projects_dir().resolve()
    path = root / slug
    if (not slug or slug.startswith(".") or Path(slug).name != slug
            or path.resolve().parent != root or path.is_symlink() or not (path / PROJECT_FILE).is_file()):
        raise HTTPException(404, detail="No such project.")
    return path


def _active(path):
    project = state().project
    return project if project.path.resolve() == path else None


def _revision(path):
    st = state()
    digest = hashlib.sha256(st.history.version(path).encode())
    digest.update(repr((path.name, path.stat().st_ino, tuple(st.settings.travel))).encode())
    if _active(path) is not None:
        digest.update(f"open:{st.session_id}:{st.project_revision}".encode())
    else:
        digest.update(b"closed:")
        digest.update((path / PROJECT_FILE).read_bytes())
    # Installed program sources and assets can change independently of project.json.
    for folder, pattern in ((path / "assets", "*"), (path / "generators", "*.py"),
                            (generators.shared_dir(), "*.py")):
        for file in sorted(folder.glob(pattern)):
            if file.is_file():
                info = file.stat()
                digest.update(repr((str(file), info.st_ino, info.st_size, info.st_mtime_ns)).encode())
    return digest.hexdigest()


def _check_revision(path, expected):
    actual = _revision(path)
    if expected is not None and expected != actual:
        raise HTTPException(409, detail="The composition changed. Read the project and preview again.")
    return actual


def _asset_names(project):
    return project.asset_names()


def _prepare(path, active, staging, manifest, travel, preview):
    current = active if active is not None else Project.load(path, preserve_empty_selection=True)
    staged_path = staging / current.slug
    (staged_path / "assets").mkdir(parents=True)
    local_programs = current.path / "generators"
    if local_programs.is_dir():
        (staged_path / "generators").symlink_to(local_programs.resolve(), target_is_directory=True)
    copied_assets = set()
    for spec in manifest.areas:
        if isinstance(spec.background, paper_background.Background):
            image=asset_path(path,spec.background.asset)
            if not image.is_file():
                raise ValueError("Upload the background image to this project first")
            # Graph components can read a newly assigned image during this preview.
            shutil.copy2(image, staged_path / "assets" / image.name)
            copied_assets.add(image.name)
    if manifest.history:
        snapshot = state().history.target(path, manifest.history)
        candidate = snapshot.document_at(path, current.name)
        if not preview and snapshot.sources_match(candidate):
            # Use normal source/cache identities. Edits to geometry still take
            # place on a fresh document; the revision is checked before install.
            candidate.notes.extend(candidate.load_geometry())
            changes = {"created": [], "updated": [], "unchanged": [], "history": manifest.history}
            return current, candidate, changes, {}, None, None
        candidate = snapshot.restore(staged_path, current.name)
    else:
        candidate = deepcopy(current)
        candidate.path = staged_path
        for name in _asset_names(current):
            source = asset_path(current.path, name)
            if source.is_file():
                shutil.copy2(source, candidate.assets_dir / name)
                copied_assets.add(name)
    changes = compose(candidate, manifest, travel)
    if manifest.history:
        changes["history"] = manifest.history
    if manifest.contents:
        prior_ids = set(candidate.areas.areas) | set(candidate.artworks.items)
        retired = []
        if manifest.contents.action == "split":
            retired = [candidate.composition_refs.get(t, {}).get("id", t) for t in manifest.contents.targets]
        candidate, result = edit_contents(candidate, manifest.contents)
        final_ids = set(candidate.areas.areas) | set(candidate.artworks.items)
        changes["contents"] = {"action": manifest.contents.action, "result": result,
                              "added": sorted((final_ids - prior_ids) | (set(retired) & final_ids)), "removed": sorted((prior_ids - final_ids) | set(retired))}
    if manifest.variables is not None:
        candidate.variables = manifest.variables.model_dump()
        variables.apply(candidate)
        candidate.variable_error = ""
        changes["variables_changed"] = candidate.variables != current.variables
    elif candidate.variables:
        candidate.refresh_variables()
    program = manifest.element_program
    if program is None and manifest.variables is not None and candidate.element_program and candidate.element_program["spec"]["enabled"]:
        program = element_script.Program.model_validate(candidate.element_program["spec"])
    if program is not None:
        previous = (candidate.element_program or {}).get("runtime", {})
        candidate.element_program, branches, output_ids, stages = element_script.evaluate(candidate, program, previous)
        changes["element_branches"] = branches
        changes["element_outputs"] = output_ids
        changes["element_stages"] = stages
        changes["element_program_changed"] = candidate.to_dict() != current.to_dict()
    if manifest.visual_graph is not None:
        # A stale client may send a fresh definition for a file it cannot interpret.
        # Validate the stored graph before allowing its replacement.
        if current.visual_graph is not None:
            visual.read_definition(current.visual_graph)
        candidate.visual_graph = visual.saved_definition(manifest.visual_graph)
        changes['graph_changed'] = candidate.visual_graph != current.visual_graph
        if candidate.visual_graph['enabled']:
            effective_graph = visual.evaluate_project(candidate, manifest.visual_graph)
            changes['graph_executed'] = effective_graph.executed
            visual.project_outputs(candidate, manifest.visual_graph, effective_graph, script_preview.scripted_artworks(candidate))
    effective = None
    if manifest.project_script is not None:
        candidate.project_script = manifest.project_script.model_dump(exclude_none=True)
        changes["script_changed"] = candidate.project_script != current.project_script
        effective = script_preview.effective_artworks(candidate, allow_empty=False)
    # Establish the immutable asset destinations before entering the commit
    # section. Keep each previously published file readable until metadata swaps.
    installs = {}
    remap = {}
    possible_installs = _asset_names(candidate)
    if not (manifest.contents and manifest.contents.action == "duplicate"):
        possible_installs -= copied_assets
    for name in possible_installs:
        source = asset_path(candidate.path, name)
        target = asset_path(current.path, name)
        if not source.exists():
            continue  # Preserve an existing broken row whose asset is missing.
        if not target.exists():
            installs[name] = source
        elif not _same_file(source, target):
            fresh = f"composition-{uuid4().hex}{source.suffix}"
            remap[name] = fresh
            publish_new_file(source, candidate.assets_dir / fresh)
            installs[fresh] = source
    for art in candidate.artworks.items.values():
        for member in art.members:
            if member.asset in remap:
                member.asset = remap[member.asset]
    # Restoring a missing original can change the files without changing the
    # serialized object (its content-derived filename is already correct).
    for key in changes["unchanged"][:]:
        ref = candidate.composition_refs.get(key)
        if ref is None:
            continue
        if ref["kind"] == "artwork":
            artwork = candidate.artworks.get(ref["id"])
            if any(member.asset in installs for member in artwork.members):
                changes["unchanged"].remove(key)
                changes["updated"].append(key)
    plan, svg = None, None
    if preview or changes["created"] or changes["updated"] or manifest.contents or changes.get("plotter_moved"):
        items = collect_items(PlanReq(), candidate, effective=effective)
        plan, svg = planning.build_job(items, travel=travel, want_estimate=False,
                                       project_path=candidate.path, areas=candidate.areas, pose=candidate.plotter_pose)
        plan["scope"] = {"scope": "all", "id": None}
    return current, candidate, changes, installs, plan, svg


def _same_file(a: Path, b: Path):
    if a.stat().st_size != b.stat().st_size:
        return False
    with a.open("rb") as first, b.open("rb") as second:
        while chunk := first.read(128 * 1024):
            if chunk != second.read(len(chunk)):
                return False
        return not second.read(1)


def _install(live, candidate: Project, installs, retired_artworks=(), history_direction=None):
    is_active = _active(live.path.resolve()) is not None
    # Selection may change while the candidate is prepared. It belongs to the
    # person using the editor and is excluded from composition requests.
    candidate.selected_area = live.selected_area if live.selected_area in candidate.areas else None
    if live.selected_artwork in candidate.artworks and live.selected_artwork not in retired_artworks:
        candidate.selected_artwork = live.selected_artwork
    else:
        candidate.selected_artwork = None
    candidate.path = live.path
    old_assets = _asset_names(live)
    installed = []
    try:
        if installs:
            candidate.assets_dir.mkdir(exist_ok=True)
        for name, source in installs.items():
            target = candidate.assets_dir / name
            publish_new_file(source, target)  # staging is on this volume; never overwrite
            installed.append(target)
        candidate.save()  # project.json is the single atomic commit point
    except OSError:
        for path in installed:
            path.unlink(missing_ok=True)
        raise
    if is_active:
        st = state()
        st.set_project(candidate, history_direction=history_direction)
        st.composition_epoch += 1
    else:
        state().history.record(candidate, history_direction)
    for name in old_assets - _asset_names(candidate):
        try:
            (live.assets_dir / name).unlink(missing_ok=True)
        except OSError:
            pass  # The committed document no longer references this source.


def check_running_edit(project, manifest):
    if not state().device.plot.running:
        return
    if manifest.history or manifest.plotter_alignment or manifest.variables is not None or manifest.project_script is not None or manifest.visual_graph is not None or manifest.element_program is not None:
        no_plot_running()
    targets = {"areas": [], "artworks": []}
    for group, specs in (("areas", manifest.areas), ("artworks", manifest.elements)):
        for spec in specs:
            target = spec.existing_id or project.composition_refs.get(spec.key, {}).get("id")
            if not target:
                no_plot_running()
            targets[group].append(target)
    if manifest.contents:
        for key in manifest.contents.targets:
            target = project.composition_refs.get(key, {}).get("id", key)
            targets["areas" if target in project.areas else "artworks"].append(target)
    allow_parked(**targets)


async def _edit(slug, manifest, *, preview):
    path = _target(slug)
    active = _active(path)
    travel = tuple(state().settings.travel)
    if manifest.history and (manifest.visual_graph is not None or manifest.element_program is not None or manifest.project_script is not None or manifest.variables is not None or manifest.areas or manifest.elements or manifest.contents or manifest.plotter_alignment):
        raise HTTPException(400, detail="Use history as a separate composition edit")
    if (manifest.visual_graph is not None or manifest.element_program is not None or manifest.project_script is not None or manifest.variables is not None or manifest.contents or manifest.history or manifest.plotter_alignment) and not preview and not manifest.base_revision:
        raise HTTPException(409, detail="Preview the edit and apply with its base_revision.")
    original = _check_revision(path, manifest.base_revision)
    if not preview and active is not None:
        check_running_edit(active, manifest)
    try:
        # A sibling directory lets us install immutable assets before publishing
        # project.json. An interruption can at worst leave an unused asset.
        with TemporaryDirectory(dir=path.parent, prefix=".poiesis-compose-") as tmp:
            try:
                live, candidate, changes, installs, plan, svg = await run_in_threadpool(
                    guard, _prepare, path, active, Path(tmp), manifest, travel, preview)
            except Exception:
                _check_revision(_target(slug), original)
                raise
            _check_revision(_target(slug), original)
            if preview:
                areas = [area_row(candidate, a, travel) for a in candidate.areas.ordered()]
                return {"project_script": candidate.project_script, "variables": candidate.variables, "values": variable_values(candidate), "plotter_pose": vars(candidate.plotter_pose), "revision": original, "refs": candidate.composition_refs, "areas": areas,
                        "artworks": [artwork_row(candidate, a) for a in candidate.artworks.ordered()],
                        "changes": changes, "plan": plan, "svg": svg}
            if active is not None:
                check_running_edit(active, manifest)
            if changes.get("graph_changed") or changes.get("element_program_changed") or changes.get("script_changed") or changes.get("variables_changed") or changes["created"] or changes["updated"] or manifest.contents or manifest.history or changes.get("plotter_moved"):
                if not manifest.history and active is None:
                    state().history.record(live)
                _install(live, candidate, installs, changes.get("contents", {}).get("removed", ()), manifest.history)
            return {"revision": _revision(path), "refs": candidate.composition_refs, "changes": changes}
    except OSError as exc:
        raise HTTPException(500, detail="Could not read or save the composition files.") from exc


def variable_values(project):
    if not project.variables or project.variable_error:
        return []
    values, _ = variables.resolve(project, project.variables)
    return [dict(scope=scope, name=name, value=value) for (scope, name), value in values.items()]


def register(app: FastAPI):
    from .visual_graph import register as register_visual_graph
    register_visual_graph(app, _target, _active, _check_revision)

    @app.get("/api/layouts")
    async def layout_catalog():
        return layouts.catalog()

    @app.post("/api/projects/{slug}/layouts/prepare")
    async def prepare_layout(slug: str, req: LayoutPlacement):
        path = _target(slug)
        revision = _revision(path)
        project = _active(path) or await run_in_threadpool(guard, Project.load, path)
        manifest = guard(layouts.prepare, project, req)
        _check_revision(path, revision)
        return {**manifest, "base_revision":revision}

    @app.post("/api/projects/{slug}/layouts/save")
    async def save_layout(slug: str, req: SaveLayout):
        path = _target(slug)
        _check_revision(path, req.base_revision)
        project = _active(path) or await run_in_threadpool(guard, Project.load, path)
        _check_revision(path, req.base_revision)
        return guard(layouts.save, project, req.name, req.regions)

    @app.post("/api/projects/{slug}/paper-backgrounds")
    async def upload_background(slug: str, file: UploadFile = File(...)):
        from ..photo_source import MAX_UPLOAD
        path=_target(slug)
        raw=await file.read(MAX_UPLOAD+1)
        if len(raw)>MAX_UPLOAD:
            raise HTTPException(413,"Choose a reference photo under 32 MiB")
        return await run_in_threadpool(guard,paper_background.store_image,path,raw)

    @app.get("/api/projects/{slug}/paper-backgrounds/{asset}")
    async def background_image(slug: str, asset: str, corners: str | None = Query(None,max_length=1024), rotation: int=0):
        bg=guard(lambda:paper_background.Background(asset=asset,rotation=rotation,corners=json.loads(corners) if corners else paper_background.FULL))
        path=asset_path(_target(slug),bg.asset)
        if not path.is_file():
            raise HTTPException(404,"Missing paper background")
        headers={"Cache-Control":"private, max-age=31536000, immutable"}
        if not corners and not rotation:
            return FileResponse(path,media_type="image/jpeg",headers=headers)
        data=await run_in_threadpool(paper_background.rectify,path,bg)
        return Response(data,media_type="image/jpeg",headers=headers)

    @app.get("/api/projects/{slug}/images/{key}/render")
    async def effect_image(slug: str, key: str):
        from ..image_effects import png
        path = _target(slug)
        def build():
            project = _active(path) or Project.load(path)
            return png(project,key)
        data = await run_in_threadpool(guard,build)
        return Response(data,media_type="image/png",headers={"Cache-Control":"private, no-cache"})

    @app.get("/api/collections")
    async def catalog_collections():
        return [row for row in layouts.catalog(include_collections=True) if row.get("saved")]

    @app.patch("/api/collections/{key}")
    async def rename_collection(key: str, req: CollectionName):
        guard(collections.rename,key,req.name)
        return {"id":key,"name":req.name}

    @app.delete("/api/collections/{key}")
    async def delete_collection(key: str):
        guard(collections.remove,key)
        return {"deleted":key}

    @app.post("/api/projects/{slug}/collections")
    @app.put("/api/projects/{slug}/collections/{key}")
    async def save_collection(slug: str, req: CollectionSelection, key: str | None = None):
        path = _target(slug)
        _check_revision(path,req.base_revision)
        if key is not None:
            guard(collections.entry,key)
        project = _active(path) or guard(Project.load,path)
        return guard(collections.capture,project,req.name,req.areas,req.artworks,key)

    @app.post("/api/projects/{slug}/collections/{key}/place")
    async def place_collection(slug: str, key: str, req: CollectionPlacement):
        path = _target(slug)
        _check_revision(path,req.base_revision)
        active = _active(path)
        if active:
            no_plot_running()
        source = active or guard(Project.load,path)
        if not active:
            state().history.record(source)
        project, inserted = guard(collections.insert,source,key,req.center,req.parent)
        if active:
            state().set_project(project)
            state().composition_epoch += 1
        else:
            state().history.record(project)
        return {"inserted":inserted,"revision":_revision(path)}

    @app.get("/api/projects/{slug}/composition")
    async def snapshot(slug: str):
        """Inspect existing project geometry, native IDs and named agent references."""
        path = _target(slug)
        revision = _revision(path)
        p = _active(path)
        if p is None:
            p = await run_in_threadpool(guard, Project.load, path, preserve_empty_selection=True)
            _check_revision(_target(slug), revision)
        return {**project_state(p), "values": variable_values(p) if not p.variable_error else [], "revision": revision, "refs": p.composition_refs,
                "active": _active(path) is not None}

    @app.get("/api/projects/{slug}/script/wording-graph")
    async def wording_graph(slug: str):
        path = _target(slug)
        revision = _revision(path)
        project = _active(path) or await run_in_threadpool(guard, Project.load, path, preserve_empty_selection=True)
        proposal = script_preview.wording_graph(project)
        _check_revision(path, revision)
        return {"revision": revision, "proposal": proposal}

    @app.post("/api/projects/{slug}/script/preview")
    async def preview_project_script(slug: str, request: script_preview.PreviewRequest):
        """Rehearse a project Python script against a fresh baseline without writing project or history."""
        path = _target(slug)
        revision = _check_revision(path, request.base_revision)
        travel = tuple(state().settings.travel)

        def build():
            project = _active(path) or Project.load(path, preserve_empty_selection=True)
            return script_preview.preview(project, request, travel)

        result = await run_in_threadpool(guard, build)
        _check_revision(path, revision)
        return {**result, "revision": revision}

    @app.post("/api/projects/{slug}/variables/evaluate")
    async def evaluate_variables(slug: str, controls: variables.Controls):
        p = _active(_target(slug))
        if p is None:
            raise HTTPException(409, detail="Open the project to evaluate its controls.")
        values, _ = guard(variables.resolve, p, controls.model_dump())
        return [dict(scope=scope, name=name, value=value) for (scope, name), value in values.items()]

    @app.get("/api/projects/{slug}/composition/geometry/{artwork}")
    async def geometry(slug: str, artwork: str, member: str | None = None):
        """Inspect source-inch paths and crop by artwork key or native ID."""
        path = _target(slug)
        revision = _revision(path)
        project = _active(path)
        if project is None:
            project = await run_in_threadpool(guard, Project.load, path, preserve_empty_selection=True)
            _check_revision(_target(slug), revision)
        ref = project.composition_refs.get(artwork)
        aid = ref["id"] if ref else artwork
        return {**guard(source_geometry, project, aid, member), "revision": revision}

    @app.get("/api/projects/{slug}/composition/programs")
    async def programs(slug: str):
        """Installed program IDs and parameter schemas for this project."""
        return await run_in_threadpool(guard, generators.library, _target(slug))

    @app.put("/api/projects/{slug}/composition/programs/{gid}")
    async def install(slug: str, gid: str, body: ProgramInstall):
        path = _target(slug)
        if _active(path) is not None:
            no_plot_running()
        try:
            raw = body.source.encode("utf-8")
        except UnicodeError as exc:
            raise HTTPException(400, "Program source must be UTF-8 text.") from exc
        result = install_program(path, gid + ".py", raw, allow_retry=True)
        return {**result, "project": slug, "scope": "project"}

    @app.post("/api/projects/{slug}/composition/history")
    async def step_history(slug: str, req: HistoryStep):
        path = _target(slug)
        st = state()
        if _active(path) is None or (req.session, req.revision) != (st.session_id, st.project_revision):
            raise HTTPException(409, detail="The project changed. Review it before restoring history.")
        await _edit(slug, CompositionManifest(history=req.direction, base_revision=_revision(path)), preview=False)
        return project_state()

    @app.post("/api/projects/{slug}/composition/preview")
    async def preview(slug: str, manifest: CompositionManifest):
        """Build the candidate composition and return its plotted paths and SVG."""
        return await _edit(slug, manifest, preview=True)

    @app.post("/api/projects/{slug}/composition/apply")
    async def apply(slug: str, manifest: CompositionManifest):
        """Apply a named composition patch as one edit, preserving the active selection."""
        return await _edit(slug, manifest, preview=False)
