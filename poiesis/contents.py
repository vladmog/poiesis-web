"""Batch Contents operations, prepared without changing the open project.

An area selection includes its descendants and every drawing placed there,
including excluded drawings. A drawing selected alongside its parent is acted
on once. Single-area deletion keeps its existing, non-recursive semantics.
"""
from __future__ import annotations

from copy import deepcopy
from pathlib import Path
import os
import shutil
import tempfile

from .project import Project, ProjectError


def _selection(project: Project, areas, artworks):
    selected_areas, selected_art = set(areas), set(artworks)
    if not selected_areas and not selected_art:
        raise ProjectError("select paper, regions or drawings first")
    # Validate even IDs covered by another selection; no partial operation.
    for aid in selected_areas:
        project.areas.get(aid)
    for aid in selected_art:
        project.artworks.get(aid)
    roots = [a.id for a in project.areas.ordered()
             if a.id in selected_areas
             and not selected_areas.intersection(project.areas.ancestors(a.id))]
    included_areas = {a.id for a in project.areas.ordered()
                      if a.id in selected_areas
                      or selected_areas.intersection(project.areas.ancestors(a.id))}
    included_art = [a.id for a in project.artworks.ordered()
                    if a.id in selected_art or a.area in included_areas]
    standalone = [aid for aid in included_art
                  if project.artworks.get(aid).area not in included_areas]
    return roots, included_areas, included_art, standalone


def set_visibility(project, areas, artworks, enabled):
    area_ids, _, _, artwork_ids = _selection(project, areas, artworks)
    if enabled:
        # Showing restores every explicit target, including a child hidden earlier.
        area_ids = list(dict.fromkeys(areas))
        artwork_ids = list(dict.fromkeys(artworks))
    for aid in area_ids:
        project.areas.get(aid).enabled = enabled
    for aid in artwork_ids:
        project.artworks.get(aid).enabled = enabled
    return {"areas": area_ids, "artworks": artwork_ids}


def _asset(project: Project, filename: str) -> Path:
    path = project.assets_dir / filename
    if not path.resolve().is_relative_to(project.assets_dir.resolve()):
        raise ProjectError("artwork source is outside the project's assets")
    return path


def duplicate(project: Project, areas, artworks, *, artwork_copies=None, staged_candidate=False):
    """Return a saved independent copy of the project and new selected IDs.

    Source copying finishes in a temporary directory before any asset is
    installed. A failed copy or save removes newly installed files, while the
    original in-memory project and atomically written project.json stay intact.
    """
    roots, included_areas, included_art, standalone = _selection(project, areas, artworks)
    # Renderers replace path buffers on edit. Share only those read-only buffers;
    # each copy keeps independent editable members, options and cache dictionaries.
    buffers = {}
    for art in project.artworks.ordered():
        for paths in [*(m.polylines for m in art.members),
                      art._cache.get("assembled"), art._cache.get("clipped")]:
            if paths is not None:
                buffers[id(paths)] = paths
    candidate = project if staged_candidate else deepcopy(project, buffers.copy())
    area_ids, art_ids = {}, {}
    for original in project.areas.ordered():
        if original.id not in included_areas:
            continue
        copy = deepcopy(original)
        copy.id = candidate.areas._new_id()
        copy.name = candidate.areas._unique_name(original.name + " copy")
        copy.parent = area_ids.get(original.parent, original.parent)
        copy.order = candidate.areas.next_order()
        copy.last_region_assignment = 0
        candidate.areas.areas[copy.id] = copy
        candidate.areas.record_region_assignment(copy)
        area_ids[original.id] = copy.id

    member_ids = {m.id for a in candidate.artworks.items.values() for m in a.members}
    copies = []
    for aid in included_art:
        original = project.artworks.get(aid)
        copy = deepcopy(original, buffers.copy())
        copy.id = candidate.artworks._new_id()
        copy.name = candidate.artworks._unique_name(original.name + " copy")
        copy.area = area_ids.get(original.area, original.area)
        copy.order = max((a.order for a in candidate.artworks.items.values()), default=-1) + 1
        for member in copy.members:
            n = 1
            suffix = Path(member.asset).suffix if member.asset else ".svg"
            while f"file{n}" in member_ids or (candidate.assets_dir / f"file{n}{suffix}").exists():
                n += 1
            member.id = f"file{n}"
            member_ids.add(member.id)
            if member.asset:
                source = _asset(project, member.asset)
                member.asset = f"{member.id}{suffix}"
                copies.append((source, candidate.assets_dir / member.asset))
        candidate.artworks.items[copy.id] = copy
        art_ids[aid] = copy.id

    from . import variables
    variables.duplicate(candidate, area_ids, art_ids)
    installed = []
    try:
        with tempfile.TemporaryDirectory(prefix=".contents-copy-", dir=project.path) as directory:
            staged = []
            for source, destination in copies:
                temporary = Path(directory) / destination.name
                shutil.copyfile(source, temporary)
                staged.append((temporary, destination))
            if staged:
                candidate.assets_dir.mkdir(parents=True, exist_ok=True)
            for temporary, destination in staged:
                os.replace(temporary, destination)
                installed.append(destination)
            if not staged_candidate:
                candidate.save()
    except OSError as exc:
        for path in installed:
            path.unlink(missing_ok=True)
        raise ProjectError(f"could not duplicate the selection: {exc}") from exc
    if artwork_copies is not None:
        artwork_copies.update(art_ids)
    return candidate, {"areas": [area_ids[aid] for aid in roots],
                       "artworks": [art_ids[aid] for aid in standalone]}


def delete(project: Project, areas, artworks, groups=()) -> Project:
    """Recursively remove a selection, saving before removing unused assets."""
    group_ids = set(groups)
    panels = project.variables.get("groups", [])
    if group_ids.difference(g["id"] for g in panels):
        raise ProjectError("Selected parameter group no longer exists")
    included_areas, included_art = set(), []
    if areas or artworks or not group_ids:
        _, included_areas, included_art, _ = _selection(project, areas, artworks)
    candidate = deepcopy(project)
    if group_ids:
        candidate.variables["groups"] = [g for g in candidate.variables["groups"] if g["id"] not in group_ids]
        owned = {g["id"] for g in panels if g["id"] in group_ids and g.get("script_owned")}
        if owned and candidate.element_program:
            runtime = candidate.element_program.setdefault("runtime", {})
            runtime["dismissed_panels"] = sorted(owned.union(runtime.get("dismissed_panels", [])))
    removed_assets = {m.asset for aid in included_art
                      for m in candidate.artworks.get(aid).members if m.asset}
    # Validate file boundaries before saving anything.
    for asset in removed_assets:
        _asset(project, asset)
    for aid in included_art:
        del candidate.artworks.items[aid]
    for aid in included_areas:
        del candidate.areas.areas[aid]
    candidate._reselect()
    try:
        candidate.save()
    except OSError as exc:
        raise ProjectError(f"could not delete the selection: {exc}") from exc
    kept_assets = {m.asset for a in candidate.artworks.items.values() for m in a.members if m.asset}
    for asset in removed_assets - kept_assets:
        try:
            _asset(candidate, asset).unlink(missing_ok=True)
        except OSError:
            # A leftover unused source is preferable to failing an already
            # committed deletion; the remaining document never references it.
            pass
    return candidate


def delete_keep_contents(project: Project, areas, artworks) -> Project:
    """Delete one container and promote its immediate contents in one save."""
    if len(areas) != 1 or artworks:
        raise ProjectError("select one paper or region to delete and keep its contents")
    from .areas import express_within, project_into

    candidate = deepcopy(project)
    aid = areas[0]
    parent = candidate.areas.get(aid).parent
    old_quad = candidate.areas.try_resolve(aid)[0]
    parent_quad = candidate.areas.try_resolve(parent)[0] if parent else None
    for art in candidate.artworks.ordered():
        if art.area != aid:
            continue
        if old_quad and parent_quad:
            frame = project_into(old_quad, art.canvas_frame) if art.canvas_frame else old_quad
            art.canvas_frame = express_within(parent_quad, frame)
        art.area = parent
        art.invalidate()
    candidate.areas.delete(aid)
    candidate._reselect()
    candidate.save()
    return candidate
