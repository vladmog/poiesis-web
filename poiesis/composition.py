"""Named, editable composition patches applied to an isolated project candidate."""
from __future__ import annotations

from graphlib import CycleError, TopologicalSorter
import re
from typing import Annotated, Literal

from pydantic import AliasChoices, Field, FiniteFloat, StringConstraints

from .variables import Controls
from .script_preview import SavedScript
from .graph.model import Graph
from .element_script import Program as ElementProgram
from .areas import Corners, rect_to_quad, to_inches
from .registration import register_edge
from .region_shapes import check_outline, regular_outline, edge_frame
from . import contents
from .crop import CORNER_KEYS, Crop
from .effects import MAX_EFFECTS, MAX_GRID, validate_stack
from .project import ProjectError
from .composition_sources import CadSource, PhotoSource, ProgramSource, StrictModel, SvgSource, TextSource, apply_source


Key = Annotated[str, StringConstraints(pattern=r"^[A-Za-z][A-Za-z0-9_.-]*$", max_length=128)]
Unit = Literal["mm", "cm", "in"]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class Rect(StrictModel):
    x: FiniteFloat
    y: FiniteFloat
    width: Annotated[FiniteFloat, Field(gt=0)]
    height: Annotated[FiniteFloat, Field(gt=0)]
    unit: Literal["mm", "cm", "in", "norm"]


class Margin(StrictModel):
    value: Annotated[FiniteFloat, Field(ge=0)]
    unit: Unit


Point = Annotated[list[FiniteFloat], Field(min_length=2, max_length=2)]
Quad = Annotated[list[Point], Field(min_length=4, max_length=4)]


class Placement(StrictModel):
    canvas_frame: Quad | None = Field(None, description="TL, TR, BR, BL in parent-normalized coordinates; null resets sizing")
    fit_mode: Literal["contain", "stretch", "actual"] | None = None
    align: Literal["tl", "tc", "tr", "cl", "cc", "cr", "bl", "bc", "br"] | None = None
    margin: Margin | None = None
    rotate_deg: FiniteFloat | None = None


class Effect(StrictModel):
    id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
    enabled: bool = True


class GridEffect(Effect):
    type: Literal["grid"]
    rows: int = Field(3, ge=1, le=MAX_GRID)
    cols: int = Field(3, ge=1, le=MAX_GRID)
    order: list[int] | None = Field(None, description="Source cell at each destination, in row-major order")


class WarpEffect(Effect):
    type: Literal["warp"]
    axis: Literal["x", "y"] = "y"
    amount: FiniteFloat = Field(.1, ge=-1, le=1)
    waves: FiniteFloat = Field(1, ge=.25, le=8)


class FlutedGlassEffect(Effect):
    type: Literal["fluted_glass"]
    subdivisions_x: int | None = Field(None, strict=True, ge=1, le=MAX_GRID, description="Columns across the frame (default 12); 1 disables X refraction")
    subdivisions_y: int | None = Field(None, strict=True, ge=1, le=MAX_GRID, description="Rows down the frame (default 8); 1 disables Y refraction")
    pitch_mm: FiniteFloat | None = Field(None, ge=1, le=20, description="Legacy fixed-width vertical flutes")
    gap_mm: FiniteFloat = Field(12, ge=0, le=100, description="Air gap behind the glass in mm")
    ior: FiniteFloat = Field(1.52, ge=1, le=1.8, description="Glass index of refraction")


class PerlinEffect(Effect):
    type: Literal["perlin"]
    scale_mm: FiniteFloat = Field(15, ge=.1, le=10000, description="Noise lattice spacing in millimeters")
    amplitude_x_mm: FiniteFloat = Field(2, ge=0, le=1000)
    amplitude_y_mm: FiniteFloat = Field(2, ge=0, le=1000)
    seed: int = Field(0, ge=0, le=65535)


class CropEffect(Effect):
    type: Literal["crop"]
    left: FiniteFloat = Field(.1, ge=0, le=1)
    top: FiniteFloat = Field(.1, ge=0, le=1)
    right: FiniteFloat = Field(.9, ge=0, le=1)
    bottom: FiniteFloat = Field(.9, ge=0, le=1)


StackEntry = Annotated[GridEffect | WarpEffect | PerlinEffect | FlutedGlassEffect | CropEffect, Field(discriminator="type")]


class Node(StrictModel):
    key: Key
    existing_id: str | None = None
    name: Name | None = None
    parent: str | None = None
    enabled: bool | None = None
    effects: Annotated[list[StackEntry], Field(max_length=MAX_EFFECTS)] | None = None


from .paper_background import Background, SolidBackground

class AreaSpec(Node):
    reference_photo: Literal[True] | None = Field(None, description="Use a paper frame and uploaded image background as a Photo container.")
    background: Background | SolidBackground | None = Field(None, description="Paper background image or solid RGB color. Null restores the default paper appearance.")
    net_glue_tabs: bool | None = Field(None, description="Folding-net geometry setting. Use layouts/prepare to update this and its guide drawings together.")
    net_template: Literal["Cube","Octahedron","Dodecahedron"] | None = None
    seams: Annotated[list[int], Field(max_length=32)] | None = Field(None, description="Signed seam IDs in clockwise edge order within a layout. Negative values reverse the seam fraction.")
    outline_uv: Annotated[list[Point], Field(max_length=32)] | None = Field(None, description="Clockwise convex mask in frame UV; [] resets to the full frame.")
    polygon_sides: Annotated[int, Field(ge=3, le=32)] | None = None
    top_edge: Annotated[int, Field(ge=0, le=31)] | None = Field(None, description="Zero-based clockwise edge to use as the top of the drawing frame.")
    auto_parent: bool = Field(False, description="For a region with a machine-inch quad and no explicit parent, choose the containing region or paper on creation only.")
    kind: Literal["paper", "region"] | None = None
    rect: Rect | None = None
    quad: Quad | None = Field(None, description="Four machine-inch corners in TL, TR, BR, BL order")
    coupled: bool | None = None


class ElementSpec(Node):
    root_placed: bool | None = Field(None, description="Place artwork directly on the canvas. Its canvas_frame is in document inches.")
    net_guide: Literal["cut","fold","tabs"] | None = None
    source: Annotated[TextSource | SvgSource | ProgramSource | PhotoSource | CadSource, Field(discriminator="type")] | None = None
    placement: Placement | None = None
    member_crops: dict[str, Quad | None] = Field(default_factory=dict, description="Crops by SVG member ID in source inches; null resets a member crop")
    crop: Quad | None = Field(None, description="Artwork crop in source inches, TL, TR, BR, BL; null resets")


class ContentsEdit(StrictModel):
    action: Literal["hide", "show", "duplicate", "delete", "delete_keep_contents", "merge", "split", "reorder"]
    targets: Annotated[list[Key], Field(min_length=1, description="Composition keys or native IDs; reorder takes every drawing in plot order")]


class PlotterAlignment(StrictModel):
    area: Key = Field(validation_alias=AliasChoices("area", "paper"),
                      description="Paper or region key or native ID. Legacy spelling: paper.")
    edge: Literal["top", "right", "bottom", "left"] | Annotated[int, Field(ge=0, le=31)]
    corner: Point | None = Field(None, description="Precision datum in machine inches at the clockwise start of the edge")
    along: Point | None = Field(None, description="Machine inches at a point farther along the selected edge clockwise")


class CompositionManifest(StrictModel):
    """A partial upsert. Omitted nodes and omitted properties are preserved."""

    areas: list[AreaSpec] = Field(default_factory=list)
    elements: list[ElementSpec] = Field(default_factory=list)
    history: Literal["undo", "redo"] | None = Field(None, description="Restore one composition edit. Use alone and apply with the preview revision.")
    visual_graph: Graph | None = Field(None, description="Versioned visual definition. Component catalog at /api/visual-graph/components.")
    element_program: ElementProgram | None = Field(None, description="Project Python graph with named data-tree captures of native element IDs. Preview and apply with base_revision.")
    project_script: SavedScript | None = Field(None, description="Save the project Python script. Enable calculated output on canvas and plot, or disable to use the authored layout. Apply with base_revision.")
    variables: Controls | None = Field(None, description="Replace scoped variable definitions and drawing bindings. Apply with base_revision.")
    contents: ContentsEdit | None = Field(None, description="One Contents action after area and element edits. Apply requires the preview revision.")
    plotter_alignment: PlotterAlignment | None = None
    base_revision: str | None = None


def _bind(project, spec, kind):
    ref = project.composition_refs.get(spec.key)
    if ref and (ref["kind"] != kind or spec.existing_id is not None and ref["id"] != spec.existing_id):
        raise ProjectError(f"{spec.key}: already identifies {ref['kind']} {ref['id']!r}")
    owner = project.areas if kind == "area" else project.artworks
    object_id = ref["id"] if ref else spec.existing_id
    if object_id is None:
        return None
    if object_id not in owner:
        raise ProjectError(f"{spec.key}: {kind} {object_id!r} does not exist")
    if not ref and {"kind": kind, "id": object_id} in project.composition_refs.values():
        raise ProjectError(f"{spec.key}: {object_id!r} already belongs to another composition key")
    project.composition_refs[spec.key] = {"kind": kind, "id": object_id}
    return owner.get(object_id)


def _parent_id(project, reference):
    if reference is None:
        return None
    target = project.composition_refs.get(reference)
    if target and target["kind"] == "area":
        return target["id"]
    if reference in project.areas:
        return reference
    raise ProjectError(f"unknown parent area {reference!r}")


def _properties(owner, spec):
    if spec.enabled is not None:
        owner.enabled = spec.enabled
    if spec.effects is not None:
        owner.effects = validate_stack([effect.model_dump(exclude_none=True) for effect in spec.effects])


def _set_area(project, area, spec, parent, travel):
    areas = project.areas
    changed_parent = area.parent != parent
    if spec.kind:
        area.kind = spec.kind
    if spec.name is not None:
        area.name = areas._unique_name(spec.name, ignore=area.id)

    if spec.quad is not None:
        if spec.rect is not None:
            raise ProjectError("choose either rect or quad")
        if changed_parent:
            area.parent, area.coupled = parent, parent is not None
            area.uv = None
        if spec.coupled is False:
            area.coupled = False
        areas.set_corners(area.id, Corners.from_quad(spec.quad))
        areas.resolve_checked(area.id)
        if changed_parent:
            areas.record_region_assignment(area)
    elif spec.rect is not None:
        rect = spec.rect
        if parent:
            sx, sy = areas.parent_unit_scale(parent, rect.unit)
            area.parent, area.coupled, area.units = parent, True, "norm"
            areas.set_rect(area.id, rect.x * sx, rect.y * sy, rect.width * sx, rect.height * sy)
        else:
            sx, sy = travel if rect.unit == "norm" else (to_inches(1, rect.unit),) * 2
            quad = rect_to_quad(rect.x * sx, rect.y * sy, rect.width * sx, rect.height * sy)
            area.parent, area.coupled, area.uv, area.units = None, False, None, rect.unit
            areas.set_corners(area.id, Corners.from_quad(quad))
            areas.resolve_checked(area.id)
        if changed_parent:
            areas.record_region_assignment(area)
    elif changed_parent:
        areas.set_parent(area.id, parent)
    if spec.coupled is not None and spec.coupled != area.coupled:
        (areas.couple if spec.coupled else areas.decouple)(area.id)
    if spec.polygon_sides is not None or spec.outline_uv is not None or spec.top_edge is not None:
        if area.kind != "region":
            raise ValueError("Only regions have polygon outlines.")
        frame = areas.resolve_checked(area.id)
        if spec.polygon_sides is not None and spec.outline_uv is not None:
            raise ValueError("Choose a regular polygon or an explicit outline.")
        if spec.outline_uv is not None:
            area.outline_uv = check_outline(spec.outline_uv) if spec.outline_uv else []
            area.top_edge = 0
            area.seams = []
        if spec.polygon_sides is not None:
            area.outline_uv = regular_outline(spec.polygon_sides, frame)
            area.top_edge = 0
            area.seams = []
        if spec.top_edge is not None or spec.polygon_sides is not None:
            i = spec.top_edge or 0
            if i >= len(area.outline_uv):
                raise ValueError("Choose an edge of this polygon.")
            quad, uv = edge_frame(area.boundary(frame), i)
            areas.set_corners(area.id, Corners.from_quad(quad))
            area.outline_uv, area.top_edge = uv, i
    if spec.seams is not None:
        if spec.seams and (len(spec.seams)!=len(area.outline_uv) or not all(spec.seams)):
            raise ValueError("Each polygon edge needs a nonzero seam ID.")
        area.seams = list(spec.seams)
    if spec.net_template:
        area.net_template = spec.net_template
    if spec.net_glue_tabs is not None:
        area.net_glue_tabs = spec.net_glue_tabs
    if "background" in spec.model_fields_set:
        if spec.background and area.kind!="paper":
            raise ProjectError("Backgrounds belong to papers")
        area.background=spec.background.model_dump(mode="json") if spec.background else None
    if spec.reference_photo:
        area.reference_photo = True
    if area.reference_photo and (area.kind != "paper" or not (area.background or {}).get("asset")):
        raise ProjectError("A Photo requires an image and a paper frame.")
    _properties(area, spec)


def _crop(quad):
    return Crop.from_dict(dict(zip(CORNER_KEYS, quad))) if quad else None


def _set_element(project, art, spec):
    parent = (_parent_id(project, spec.parent) if "parent" in spec.model_fields_set
              else art.area if art else None)
    if art is None and ((parent is None and not spec.root_placed) or spec.source is None):
        raise ProjectError("a new element needs a parent and a source")
    if parent is not None:
        project.areas.resolve_checked(parent)
    if spec.source is not None:
        art = apply_source(project, art, spec.source, parent, spec.name or spec.key)
    if spec.root_placed and parent is not None:
        raise ProjectError("A canvas drawing cannot also have a parent")
    project.artworks.assign(art.id, parent)
    if parent or spec.root_placed is not None:
        art.root_placed = bool(spec.root_placed and not parent)
    if spec.name is not None:
        project.artworks.rename(art.id, spec.name)
    if spec.placement:
        values = spec.placement.model_dump(exclude_none=True)
        if spec.placement.margin is not None:
            values["margin"] = to_inches(spec.placement.margin.value, spec.placement.margin.unit)
        if "canvas_frame" in spec.placement.model_fields_set:
            values["canvas_frame"] = spec.placement.canvas_frame
        art.set_placement(values)
    if "crop" in spec.model_fields_set:
        art.set_crop(_crop(spec.crop))
    for member_id, quad in spec.member_crops.items():
        member = next((m for m in art.members if m.id == member_id), None)
        if member is None or member.kind != "svg":
            raise ProjectError(f"unknown SVG member {member_id!r}")
        member.crop = _crop(quad)
        art.invalidate()
    if spec.net_guide:
        art.net_guide = spec.net_guide
    _properties(art, spec)
    return art


def compose(project, manifest: CompositionManifest, travel):
    """Mutate only the staged candidate. Return native creation/update classifications."""
    specs = [("area", a) for a in manifest.areas] + [("artwork", a) for a in manifest.elements]
    changes = {"created": [], "updated": [], "unchanged": []}
    before = {}
    nodes = {}
    area_specs = {}
    bound_before = set(project.composition_refs)
    for kind, spec in specs:
        if spec.key in nodes:
            raise ProjectError(f"duplicate composition key {spec.key!r}")
        if (re.fullmatch(r"(area|art)\d+", spec.key) or spec.key in project.areas
                or spec.key in project.artworks):
            raise ProjectError(f"{spec.key!r} is a native object ID; use a distinct key and existing_id")
        node = _bind(project, spec, kind)
        before[spec.key] = node.to_dict() if node else None
        if kind == "area":
            if node is None:
                if spec.rect is None and spec.quad is None:
                    raise ProjectError(f"{spec.key}: a new area needs a rectangle")
                node = project.areas.add(spec.name or spec.key, kind=spec.kind or ("region" if spec.parent else "paper"))
                project.composition_refs[spec.key] = {"kind": "area", "id": node.id}
            area_specs[node.id] = spec
        nodes[spec.key] = node

    # Sort the complete final graph so forward references and existing parents
    # being moved in this same request resolve in the intended coordinate frame.
    parents = {a.id: a.parent for a in project.areas.areas.values()}
    for aid, spec in area_specs.items():
        if "parent" in spec.model_fields_set:
            parents[aid] = _parent_id(project, spec.parent)
    try:
        order = tuple(TopologicalSorter({aid: (p,) if p else () for aid, p in parents.items()}).static_order())
    except CycleError as exc:
        raise ProjectError(f"parent cycle in composition: {' -> '.join(exc.args[1])}") from exc
    changed_frames = set()
    for aid in order:
        spec = area_specs.get(aid)
        if spec:
            area = nodes[spec.key]
            if area.parent != parents[aid] or spec.rect or spec.quad or spec.coupled is not None:
                changed_frames.add(aid)
            try:
                _set_area(project, area, spec, parents[aid], travel)
            except ValueError as exc:
                raise ProjectError(f"{spec.key}: {exc}") from exc
        if parents[aid] in changed_frames and project.areas.get(aid).relative:
            project.areas.resolve_checked(aid)
            project.areas.refresh_cache(aid)
            changed_frames.add(aid)

    for aid, spec in area_specs.items():
        if not spec.auto_parent:
            continue
        if nodes[spec.key].kind != "region" or spec.quad is None or "parent" in spec.model_fields_set or spec.coupled is False:
            raise ProjectError(f"{spec.key}: auto_parent needs a region quad without an explicit parent or decoupling")
        if before[spec.key] is None:
            parent = project.areas.containing_area(spec.quad, exclude=aid)
            if parent:
                project.areas.set_parent(aid, parent)

    for spec in manifest.elements:
        try:
            art = _set_element(project, nodes[spec.key], spec)
        except (ValueError, FileNotFoundError) as exc:
            raise ProjectError(f"{spec.key}: {exc}") from exc
        project.composition_refs[spec.key] = {"kind": "artwork", "id": art.id}
        nodes[spec.key] = art
    for _, spec in specs:
        if before[spec.key] is None:
            status = "created"
        elif spec.key not in bound_before or nodes[spec.key].to_dict() != before[spec.key]:
            status = "updated"
        else:
            status = "unchanged"
        changes[status].append(spec.key)
    if manifest.plotter_alignment:
        reg = manifest.plotter_alignment
        aid = _parent_id(project, reg.area)
        area = project.areas.get(aid)
        if area.outline_uv and not isinstance(reg.edge,int):
            raise ProjectError("Choose a numbered polygon edge.")
        pose = register_edge(area.boundary(project.areas.resolve_checked(aid)), reg.edge, reg.corner, reg.along, travel)
        changes["plotter_moved"] = pose != project.plotter_pose
        project.plotter_pose = pose
    return changes


def edit_contents(project, edit):
    """Use Studio's Contents operations against the private staging project."""
    areas, arts = [], []
    for target in edit.targets:
        ref = project.composition_refs.get(target)
        native = ref["id"] if ref else target
        if native in project.areas:
            areas.append(native)
        elif native in project.artworks:
            arts.append(native)
        else:
            raise ProjectError(f"unknown Contents target {target!r}")
    if len(set(areas + arts)) != len(edit.targets):
        raise ProjectError("each Contents target must be distinct")
    if edit.action in ("hide", "show"):
        return project, contents.set_visibility(project, areas, arts, edit.action == "show")
    if edit.action == "duplicate":
        return contents.duplicate(project, areas, arts)
    if edit.action == "delete_keep_contents":
        return contents.delete_keep_contents(project, areas, arts), {}
    if edit.action == "delete":
        return contents.delete(project, areas, arts), {}
    if areas:
        raise ProjectError(f"{edit.action} takes drawing targets")
    if edit.action == "merge":
        ids = [project.artworks.merge(arts).id]
    elif edit.action == "split":
        if len(arts) != 1:
            raise ProjectError("split takes one merged drawing")
        project.composition_refs = {k: v for k, v in project.composition_refs.items() if v["id"] != arts[0]}
        ids = [piece.id for piece in project.artworks.split(arts[0])]
    else:
        if set(arts) != set(project.artworks.items):
            raise ProjectError("reorder takes every drawing exactly once")
        project.artworks.reorder(arts)
        ids = arts
    project.prune_composition_refs()
    return project, {"artworks": ids}
