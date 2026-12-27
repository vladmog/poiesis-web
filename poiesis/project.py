"""A project: the drawing areas, the artwork, and how they go together.

Everything that describes a piece of work lives here and is saved as one
self-contained folder:

    projects/<slug>/
      project.json      areas, artwork, names, what is selected
      assets/           original SVGs, photos and CAD meshes

The copies are the point. A project that referenced the SVGs where they happen
to sit on disk would break the first time one was moved or re-exported, and
could not be duplicated by copying it. Studio can reuse cached pen paths on open. The original assets and
parameters remain the editable sources for rebuilding the geometry.

Machine settings are deliberately *not* here. Pen heights and speeds describe
the plotter in front of you, not the drawing, and belong to the machine across
every project.
"""
from __future__ import annotations

import json
import os
import re
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from typing import Dict, List, Optional
from uuid import uuid4

from . import path_cache, cad_source, generators, photo_source, text_source
from .registration import PlotterPose
from .areas import Area, AreaError, AreaSet, Corners
from .artwork import (
    CAD, GEN, PHOTO, TEXT, Artwork, ArtworkError, ArtworkSet, Import, parse_svg,
)

SCHEMA_VERSION = 3  # Visual definitions must survive a save from an older Studio.
ASSETS = "assets"
PROJECT_FILE = "project.json"
DEFAULT_NAME = "Untitled"
DEFAULT_AREA_NAME = "Paper"


def _retire_spiral_options(document):
    """Open old experimental plots as ordinary spirals. Leave the source file intact."""
    from copy import deepcopy

    retired = {"spiral_weave", "weave_mm", "weave_twist"}
    graph = document.get("visual_graph") or {}
    nodes = {node["id"] for node in graph.get("nodes", []) if node.get("kind") == "photo_spiral"}
    bindings = (document.get("variables") or {}).get("bindings", [])
    if not (nodes or any(b.get("field") in retired for b in bindings)
            or any(retired.intersection(member.get("photo_options") or {})
                   for art in document.get("artworks", []) for member in art.get("members", []))):
        return document
    doc = deepcopy(document)
    for art in doc.get("artworks", []):
        for member in art.get("members", []):
            for key in retired:
                (member.get("photo_options") or {}).pop(key, None)
    if nodes:
        graph = doc["visual_graph"]
        for node in graph["nodes"]:
            if node["id"] in nodes:
                for key in retired:
                    node.get("settings", {}).pop(key, None)
        graph["wires"] = [w for w in graph.get("wires", [])
                          if w.get("target") not in nodes or w.get("port") not in retired]
    if bindings:
        variables = doc["variables"]
        variables["bindings"] = [b for b in bindings if b.get("field") not in retired]
        # Keep definitions for scripts and any controls still used elsewhere.
        dedicated = {b["name"] for b in bindings if b.get("field") in retired
                     and b.get("name") == b.get("field") and not b.get("scope")}
        dedicated.difference_update(b.get("name") for b in variables["bindings"])
        for group in variables.get("groups", []):
            group["inputs"] = [i for i in group.get("inputs", [])
                               if not (i.get("kind") == "slider" and not i["variable"].get("scope")
                                       and i["variable"]["name"] in dedicated)]
    return doc


class ProjectError(ValueError):
    """A project could not be read, written or changed as asked."""


def slugify(name: str) -> str:
    """A directory name for a project title. Never empty, never a path."""
    s = re.sub(r"[^a-z0-9]+", "-", (name or "").strip().lower()).strip("-")
    return s[:60] or "project"


@lru_cache(maxsize=4)
def _cached_mesh(path: Path, stamp, target_faces):
    with path.open("rb") as stream:
        return cad_source.decode(stream.read(cad_source.MAX_UPLOAD + 1), path.name, target_faces=target_faces)


# --- the project ------------------------------------------------------------


@dataclass
class Project:
    path: Path
    name: str = DEFAULT_NAME
    areas: AreaSet = field(default_factory=AreaSet)
    artworks: ArtworkSet = field(default_factory=ArtworkSet)
    selected_area: Optional[str] = None
    selected_artwork: Optional[str] = None
    notes: List[str] = field(default_factory=list)
    composition_refs: Dict[str, Dict[str, str]] = field(default_factory=dict)

    variables: dict = field(default_factory=dict)
    variable_error: str = ""
    project_script: dict | None = None
    visual_graph: dict | None = None
    element_program: dict | None = None

    plotter_pose: PlotterPose = field(default_factory=PlotterPose)

    # --- identity ---

    @property
    def slug(self) -> str:
        return self.path.name

    @property
    def assets_dir(self) -> Path:
        return self.path / ASSETS

    # --- selection ---

    def select_area(self, aid: Optional[str]) -> Optional[str]:
        if aid is not None and aid not in self.areas:
            raise ProjectError(f"no drawing area {aid!r}")
        self.selected_area = aid
        return aid

    def select_artwork(self, aid: Optional[str]) -> Optional[str]:
        if aid is not None and aid not in self.artworks:
            raise ProjectError(f"no artwork {aid!r}")
        self.selected_artwork = aid
        return aid

    def area(self) -> Optional[Area]:
        if self.selected_area and self.selected_area in self.areas:
            return self.areas.get(self.selected_area)
        return None

    def artwork(self) -> Optional[Artwork]:
        if self.selected_artwork and self.selected_artwork in self.artworks:
            return self.artworks.get(self.selected_artwork)
        return None

    def _reselect(self) -> None:
        """Keep the selection pointing at something that exists."""
        if self.selected_area not in self.areas:
            remaining = self.areas.ordered()
            self.selected_area = remaining[0].id if remaining else None
        if self.selected_artwork not in self.artworks:
            remaining = self.artworks.ordered()
            self.selected_artwork = remaining[0].id if remaining else None

    # --- areas ---

    def delete_area(self, aid: str) -> Dict:
        """Remove an area, keeping its children in place and its artwork loaded."""
        promoted = self.areas.delete(aid)
        orphaned = self.artworks.orphan_from(aid)
        self._reselect()
        return {"promoted": [a.id for a in promoted],
                "orphaned": [a.id for a in orphaned]}

    # --- artwork ---

    def _asset_name(self, member_id: str) -> str:
        return f"{member_id}.svg"

    def import_svg(self, data: str, name: str,
                   defaults: Optional[Dict] = None) -> Artwork:
        """Parse an SVG, keep a copy of it, and place it in the artwork list."""
        imp = parse_svg(data, name)
        imp.id = self.artworks._new_member_id()
        imp.asset = self._asset_name(imp.id)
        self.assets_dir.mkdir(parents=True, exist_ok=True)
        (self.assets_dir / imp.asset).write_text(data, encoding="utf-8")
        return self.artworks.add(imp, defaults=defaults)

    def import_text(self, raw: str, name: str, options: Optional[Dict] = None,
                    defaults: Optional[Dict] = None) -> Artwork:
        """Lay text out and place it in the artwork list."""
        imp = Import(id=self.artworks._new_member_id(), name=name, kind=TEXT,
                     raw_text=raw, text_options=dict(options or {}))
        self._lay_out_text(imp)
        return self.artworks.add(imp, defaults=defaults)

    @contextmanager
    def new_photo_asset(self, data: bytes):
        """Keep a validated original only if the caller finishes installing it."""
        if not data or len(data) > photo_source.MAX_UPLOAD:
            raise ArtworkError("Choose a photo smaller than 32 MiB")
        _, (width, height), suffix = photo_source.decode(BytesIO(data))
        target = self.assets_dir / f"photo-{uuid4().hex}{suffix}"
        self.assets_dir.mkdir(parents=True, exist_ok=True)
        try:
            target.write_bytes(data)
            yield target.name, {"width_px": width, "height_px": height}
        except Exception:
            target.unlink(missing_ok=True)
            raise

    def import_photo(self, data: bytes, name: str, area_id=None) -> Artwork:
        if area_id is not None:
            self.areas.get(area_id)
        with self.new_photo_asset(data) as (asset, dimensions):
            imp = Import(id=self.artworks._new_member_id(), name=name, kind=PHOTO,
                         asset=asset, photo_options=photo_source.options(), detail=dimensions)
            art = self.artworks.add(imp)
            art.area = area_id
            try:
                quad = self.areas.try_resolve(area_id)[0] if area_id else None
                photo_source.refresh(art, quad, self.path)
            except Exception:
                self.artworks.remove(art.id)
                raise
        return art

    def import_cad(self, data: bytes, filename: str, area_id=None, options=None,
                   name=None, *, target_faces=None) -> Artwork:
        """Keep the original mesh, and plot its editable camera projection."""
        if area_id is not None:
            self.areas.get(area_id)
        mesh = cad_source.decode(data, filename, target_faces=target_faces)
        target = self.assets_dir / f"cad-{uuid4().hex}{Path(filename).suffix.lower()}"
        imp = Import(id=self.artworks._new_member_id(), name=name or Path(filename).stem or "CAD",
                     kind=CAD, asset=target.name, cad_target_faces=target_faces)
        self.render_cad(imp, options, mesh=mesh)
        self.assets_dir.mkdir(parents=True, exist_ok=True)
        try:
            target.write_bytes(data)
            art = self.artworks.add(imp)
        except Exception:
            target.unlink(missing_ok=True)
            raise
        art.area = area_id
        return art

    def render_cad(self, imp: Import, changes=None, *, mesh=None):
        options = cad_source.options(imp.cad_options, changes)
        path = photo_source.asset_path(self.path, imp.asset)

        def draw():
            source = mesh
            if source is None:
                stat = path.stat()
                source = _cached_mesh(path, (stat.st_ino, stat.st_mtime_ns, stat.st_size), imp.cad_target_faces)
            detail = {"vertices": len(source.vertices), "faces": len(source.faces),
                      "format": path.suffix[1:].upper()}
            if imp.cad_target_faces is not None:
                detail["source_faces"] = source.source_faces
            return cad_source.render(source, options), detail

        try:
            if mesh is not None:
                imp.polylines, imp.detail = draw()
            else:
                key = ["cad", path_cache.asset_key(path), imp.cad_target_faces, options]
                imp.polylines, imp.detail = path_cache.rendered(self.path, key, draw)
        except FileNotFoundError as exc:
            raise ArtworkError("CAD source file is missing") from exc
        imp.cad_options = options
        imp.page = (1.0, 1.0)

    def import_generated(self, gid: str, name: Optional[str] = None,
                         params: Optional[Dict] = None,
                         defaults: Optional[Dict] = None,
                         quad=None, area_name: Optional[str] = None, boundary_uv=(), seams=()) -> Artwork:
        """Run a generator and place what it drew in the artwork list."""
        imp = Import(id=self.artworks._new_member_id(), name=name or gid,
                     kind=GEN, generator=gid, gen_params=dict(params or {}))
        self._render_generated(imp, quad, area_name, boundary_uv, seams)
        return self.artworks.add(imp, defaults=defaults)

    def _render_generated(self, imp: Import, quad=None,
                          area_name: Optional[str] = None, boundary_uv=(), seams=()) -> None:
        """Run a generator into a member. The twin of `_lay_out_text`.

        The coerced values are written back, so a file whose PARAMS changed
        leaves the stored settings matching the schema rather than drifting
        further from it every time it is opened.
        """
        res = generators.render(imp.generator or "", imp.gen_params,
                                project_path=self.path, quad=quad,
                                area_name=area_name, boundary_uv=boundary_uv, seams=seams)
        imp.polylines = res.polylines
        imp.gen_params = res.params
        imp.detail = res.detail

    def _lay_out_text(self, imp: Import) -> None:
        opts = text_source.TextOptions.from_dict(imp.text_options)
        def draw():
            laid = text_source.render(imp.raw_text or "", opts)
            if not laid.polylines:
                raise ArtworkError("that text produced no strokes")
            return laid.polylines, {"lines": laid.line_count, "overflowed": laid.overflowed,
                                    "font": opts.font, "size_in": opts.size_in}

        key = ["text", imp.raw_text, vars(opts), path_cache.directory_stamp(text_source.hershey.FONT_DIR)]
        imp.polylines, imp.detail = path_cache.rendered(self.path, key, draw)

    def delete_artwork(self, aid: str) -> Artwork:
        art = self.artworks.remove(aid)
        for m in art.members:
            self._drop_asset(m)
        self._reselect()
        return art

    def asset_names(self):
        """All raster and vector source files referenced by this document."""
        return ({m.asset for a in self.artworks.ordered() for m in a.members if m.asset}
                | {a.background["asset"] for a in self.areas.ordered() if a.background and "asset" in a.background})

    def _drop_asset(self, imp: Import) -> None:
        """Remove an asset once nothing references it."""
        if not imp.asset or Path(imp.asset).name != imp.asset:
            return
        still_used = any(m.asset == imp.asset
                         for a in self.artworks.items.values() for m in a.members)
        if still_used:
            return
        try:
            (self.assets_dir / imp.asset).unlink(missing_ok=True)
        except OSError:
            pass

    # --- geometry ---

    def load_geometry(self) -> List[str]:
        """Re-read every asset into memory. Says what could not be read.

        A missing or unparseable asset leaves that member empty rather than
        failing the whole project: the rest of the work is still openable, and
        the UI can say which file went astray.
        """
        problems: List[str] = []
        for art in self.artworks.ordered():
            for m in art.members:
                try:
                    if m.kind == CAD:
                        self.render_cad(m)
                        continue
                    if m.kind == PHOTO:
                        quad = self.areas.try_resolve(art.area)[0] if art.area else None
                        photo_source.refresh(art, photo_source.frame_quad(art, quad), self.path)
                        continue
                    if m.kind == TEXT:
                        self._lay_out_text(m)
                        continue
                    if m.kind == GEN:
                        # The areas are already built by the time geometry is
                        # loaded, so an area-local generator opens at its real
                        # size rather than snapping to it at the first plan.
                        quad, area_name = None, None
                        if art.area and art.area in self.areas:
                            quad, _ = self.areas.try_resolve(art.area)
                            area_name = self.areas.get(art.area).name
                        q, outline, seams = art.fitting_space(quad, self.areas.outline_uv(art.area), self.areas.seams(art.area))
                        self._render_generated(m, q, area_name, outline, seams)
                        continue
                    if not m.asset:
                        raise ArtworkError("no file was saved for this import")
                    path = self.assets_dir / m.asset
                    def draw():
                        fresh = parse_svg(path.read_text(encoding="utf-8", errors="replace"), m.name)
                        return fresh.polylines, [fresh.page, fresh.detail]

                    m.polylines, (page, detail) = path_cache.rendered(
                        self.path, ["svg", path_cache.asset_key(path)], draw)
                    m.page = tuple(page)
                    # Preserve integration metadata alongside the SVG parser diagnostics.
                    m.detail.pop("viewport_ignored", None)
                    m.detail.update(detail)
                except (OSError, ArtworkError, ValueError) as exc:
                    m.polylines = []
                    art.invalidate()
                    problems.append(f"{m.name}: {exc}")
            # Photo refresh installed its validated render key along with the paths.
            if art.kind != PHOTO:
                art.invalidate()
        return problems

    # --- serialisation ---

    def prune_composition_refs(self) -> None:
        """Native IDs can be reused after deletion. Drop keys at the edit that frees them."""
        self.composition_refs = {
            key: target for key, target in self.composition_refs.items()
            if isinstance(target, dict)
            and ((target.get("kind") == "area" and target.get("id") in self.areas.areas)
                 or (target.get("kind") == "artwork" and target.get("id") in self.artworks.items))
        }

    def to_dict(self) -> Dict:
        return {
            **({"visual_graph": self.visual_graph} if self.visual_graph is not None else {}),
            **({"element_program": self.element_program} if self.element_program else {}),
            **({"project_script": self.project_script} if self.project_script else {}),
            **({"variables": self.variables} if self.variables else {}),
            "schema_version": SCHEMA_VERSION if self.visual_graph is not None else 2,
            **({"plotter_pose": vars(self.plotter_pose)} if self.plotter_pose != PlotterPose() else {}),
            **({"composition_refs": self.composition_refs} if self.composition_refs else {}),
            "name": self.name,
            "areas": self.areas.to_list(),
            "artworks": self.artworks.to_list(),
            "selected_area": self.selected_area,
            "selected_artwork": self.selected_artwork,
        }

    @classmethod
    def from_dict(cls, d: Dict, path: Path) -> "Project":
        version = int(d.get("schema_version", SCHEMA_VERSION))
        if version > SCHEMA_VERSION:
            raise ProjectError(
                f"this project was saved by a newer version of Poiesis "
                f"(format {version}, this one reads {SCHEMA_VERSION})")
        d = _retire_spiral_options(d)
        areas = AreaSet.from_list(d.get("areas"))
        p = cls(
            path=path,
            plotter_pose=PlotterPose(**d.get("plotter_pose", {})),
            name=str(d.get("name") or path.name),
            composition_refs=dict(d.get("composition_refs") or {}),
            project_script=d.get("project_script"),
            visual_graph=d.get("visual_graph"),
            element_program=d.get("element_program"),
            variables=d.get("variables") or {},
            areas=areas,
            artworks=ArtworkSet.from_list(d.get("artworks")),
            selected_area=d.get("selected_area"),
            selected_artwork=d.get("selected_artwork"),
        )
        p.notes = list(areas.repair())
        p.prune_composition_refs()
        # An artwork pointing at an area that is gone keeps everything but the
        # assignment - the same rule as deleting the area by hand.
        for art in p.artworks.items.values():
            if art.area is not None and art.area not in p.areas:
                p.notes.append(f"{art.name!r} was placed in a drawing area that is gone")
                art.area = None
        p._reselect()
        return p

    def refresh_variables(self):
        if self.variables:
            from . import variables
            variables.prune(self)
            try:
                variables.apply(self)
                self.variable_error = ""
            except ValueError as exc:
                # A resize can take a derived control outside its domain. Keep
                # the last valid drawing and let the owner correct the formula.
                self.variable_error = str(exc)
        else:
            self.variable_error = ""

    def save(self) -> "Project":
        """Write the project file, all of it or none of it."""
        self.prune_composition_refs()
        script = self.project_script
        if script and script["enabled"]:
            if script.get("drawings"):
                missing_target = any(key not in self.artworks.items or not self.artworks.get(key).area
                                     for key in script["drawings"])
            else:
                missing_target = script["paper"] not in self.areas
            if missing_target:
                self.project_script = {**script, "enabled": False}
        self.refresh_variables()
        self.path.mkdir(parents=True, exist_ok=True)
        target = self.path / PROJECT_FILE
        tmp = self.path / f".{PROJECT_FILE}.{uuid4().hex}.tmp"
        try:
            tmp.write_text(json.dumps(self.to_dict(), indent=2), encoding="utf-8")
            os.replace(tmp, target)
        except (OSError, TypeError, ValueError):
            tmp.unlink(missing_ok=True)
            raise
        return self

    @classmethod
    def load(cls, path: Path, *, preserve_empty_selection: bool = False) -> "Project":
        f = path / PROJECT_FILE
        if not f.exists():
            raise ProjectError(f"no project at {path.name}")
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise ProjectError(f"could not read that project: {exc}")
        p = cls.from_dict(data, path)
        if preserve_empty_selection:
            # Opening an editor selects a default. Background composition edits
            # preserve a saved empty selection until that editor is opened.
            if data.get("selected_area") is None:
                p.selected_area = None
            if data.get("selected_artwork") is None:
                p.selected_artwork = None
        p.notes.extend(p.load_geometry())
        p.refresh_variables()
        return p

    # --- making one ---

    @classmethod
    def blank(cls, path: Path, name: str = DEFAULT_NAME) -> "Project":
        """A new project with one empty top-level area waiting for its corners."""
        p = cls(path=path, name=name)
        area = p.areas.add_absolute(DEFAULT_AREA_NAME, units="in")
        p.selected_area = area.id
        return p

    def adopt_legacy_corners(self, corners_path: Path) -> bool:
        """Take over a pre-projects calibration file, if there is one.

        Read once, when the first project is created, and never written again -
        the corners it held are now just an area like any other.
        """
        if not corners_path.exists():
            return False
        try:
            data = json.loads(corners_path.read_text(encoding="utf-8"))
            corners = Corners.from_dict(data)
        except (OSError, ValueError, AreaError):
            return False
        if not corners.complete:
            return False
        target = self.area() or (self.areas.ordered()[0] if len(self.areas) else None)
        if target is None:
            target = self.areas.add_absolute(DEFAULT_AREA_NAME, units="in")
            self.selected_area = target.id
        target.corners = corners
        target.coupled = False
        return True

    def info(self) -> Dict:
        return {
            "variables": self.variables,
            "variable_error": self.variable_error,
            "visual_graph": self.visual_graph,
            "project_script": self.project_script,
            "element_program": self.element_program["spec"] if self.element_program else None,
            "slug": self.slug,
            "plotter_pose": vars(self.plotter_pose),
            "name": self.name,
            "selected_area": self.selected_area,
            "selected_artwork": self.selected_artwork,
            "area_count": len(self.areas),
            "artwork_count": len(self.artworks),
            "notes": self.notes,
        }
