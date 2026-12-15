"""Project snapshots in, effective artwork out. Authored source fields stay intact."""

from copy import deepcopy
from dataclasses import asdict

from .. import generators, path_cache, planning, variables
from ..areas import express_within
from ..artwork import TEXT, Artwork, Import
from ..geometry import bbox
from . import media
from .components import strokes
from .model import CATALOG, Data, Graph
from .runtime import Cache, evaluate
from .versions import CURRENT, upgrade

CACHE = Cache()
UNIT = ((0, 0), (1, 0), (1, 1), (0, 1))


def container_drawings(project, containers):
    owners = set(containers.items())
    if any(key not in project.areas for key in owners):
        raise ValueError("Choose papers or regions for Containers")
    members = {key: [] for key in owners}
    for art in project.artworks.ordered():
        if not art.enabled or not art.area or project.areas.area_excluded(art.area):
            continue
        for owner in (art.area, *project.areas.ancestors(art.area)):
            if owner in members:
                members[owner].append(art.id)
    return Data("element", tuple(
        (path, tuple(dict.fromkeys(art for key in keys for art in members[key])))
        for path, keys in containers.branches
    ))


def single_area(project, refs, port):
    ids = refs.items()
    if len(ids) != 1 or ids[0] not in project.areas:
        raise ValueError(f"Choose one paper or region for {port}")
    return ids[0]


def evaluate_project(
    project, graph, *, cache=None, partial=False, variable_values=None
):
    resolved = None

    def external(kind, cfg, inputs):
        nonlocal resolved
        if kind == "placed_program":
            from .programs import bind
            entry, area = cfg["program"], cfg["area"]
            if area not in project.areas:
                return [], Data.single("ink", [])
            graph, output, destination = bind(entry["graph"], area, cfg["values"])
            for n in graph.nodes:
                if n.kind == "capture" and any(k not in project.areas and k not in project.artworks for k in n.settings["ids"]):
                    return [], Data.single("ink", [])
            evaluated = evaluate_project(project, graph, cache=cache)
            lines = evaluated.values[output].items()
            lines = placement_ink(project, area, lines, local=not destination)
            return lines, Data.single("ink", lines)
        if kind == "variable":
            if resolved is None:
                resolved = variables.resolve(
                    project, project.variables, overrides=variable_values
                )[0]
            key = (cfg["scope"], cfg["name"])
            if key not in resolved:
                raise ValueError("Choose an existing variable")
            return resolved[key], resolved[key]
        if kind == "capture":
            ids = cfg["ids"]
            if not isinstance(ids, list) or any(
                key not in project.areas and key not in project.artworks for key in ids
            ):
                raise ValueError("A captured element is missing. Update the capture.")
            return ids, ids
        if kind == "element_image" or kind.startswith(("photo_", "fx_")):
            return media.resolve(project, kind, cfg, inputs, element_ink)
        if kind == "contents":
            result = container_drawings(project, inputs["containers"])
            return result.branches, result
        if kind == "map_ink":
            frames = [
                project.areas.resolve_checked(single_area(project, inputs[port], port))
                for port in ("source", "destination")
            ]
            return frames, frames
        if kind == "output" and "area" in inputs:
            single_area(project, inputs["area"], "area")
        if kind == "wording":
            refs = inputs["elements"]
            words = {}
            for key in refs.items():
                if (
                    key not in project.artworks
                    or project.artworks.get(key).kind != TEXT
                ):
                    raise ValueError("Choose a text element")
                words[key] = project.artworks.get(key).members[0].raw_text or ""
            return words, words
        if kind != "ink":
            return None, None
        return element_ink(inputs["elements"])

    def element_ink(refs):
        stamps = {}
        for key in refs.items():
            if key in project.areas:
                a = project.areas.get(key)
                quad = project.areas.resolve_checked(key)
                stamps[key] = (quad, a.boundary(quad))
                continue
            art = project.artworks.get(key)
            owners = [art.area, *project.areas.ancestors(art.area)] if art.area else []
            files = []
            for m in art.members:
                if m.asset:
                    path = project.assets_dir / m.asset
                    files.append(path_cache.asset_key(path) if path.is_file() else None)
                if m.generator:
                    files.append(generators.stamp(m.generator, project.path))
            stamps[key] = (
                project.slug,
                art.to_dict(),
                [
                    (project.areas.resolve_checked(k), project.areas.get(k).to_dict())
                    for k in owners
                ],
                files,
            )

        frame = None
        single = len(refs.items()) == 1

        def lines(key):
            nonlocal frame
            if key in project.areas:
                if single:
                    frame = stamps[key][0]
                boundary = stamps[key][1]
                return strokes([[*boundary, boundary[0]]])
            art = deepcopy(project.artworks.get(key))
            quad = project.areas.resolve_checked(art.area) if art.area else UNIT
            placement, paths = planning.placed_paths(art, quad, project.path, project.areas)
            if single:
                frame = planning.effect_frame(art, placement, quad)
            return strokes(paths)

        def read():
            return Data(
                "ink",
                tuple(
                    (p, tuple(line for key in ids for line in lines(key)))
                    for p, ids in refs.branches
                ),
                frame,
            )

        return stamps, read

    return evaluate(
        graph, external, cache if cache is not None else CACHE, partial=partial
    )


def placement_ink(project, area, lines, *, local):
    from ..geometry import clip_to_polygon
    from ..placement import fit

    frame = project.areas.resolve_checked(area)
    if local:
        lines = fit(lines, frame).polylines
    return strokes(clip_to_polygon(lines, project.areas.get(area).boundary(frame)))


def ink_artwork(key, name, lines):
    box = bbox(lines)
    if box is None:
        return None
    x, y, r, b = box
    r = max(r, x + 0.001)
    b = max(b, y + 0.001)
    quad = ((x, y), (r, y), (r, b), (x, b))
    # An explicit source crop defines the full rectangle even for a horizontal mark.
    from ..crop import Crop

    local = [
        tuple(((px - x) / (r - x), (py - y) / (b - y)) for px, py in line)
        for line in lines
    ]
    member = Import(id=key, name=name, polylines=local)
    return Artwork(
        id=key,
        name=name,
        members=[member],
        root_placed=True,
        crop=Crop(*UNIT),
        fit_mode="stretch",
        canvas_frame=quad,
    )


def project_outputs(project, graph, result, original):
    outputs = {}
    fields = {}
    owners = {w.target: w for w in graph.wires if w.port == "area"}
    for node in graph.nodes:
        value = result.values[node.id]
        if node.kind in {"output","placed_program"}:
            key = "graph-output-" + node.id
            art = ink_artwork(
                key, node.settings.get("program", {}).get("name") or node.settings.get("name", "Graph drawing"), value.items()
            )
            if art is not None:
                if node.kind == "placed_program":
                    area = node.settings["area"]
                    art.canvas_frame = express_within(project.areas.resolve_checked(area), art.canvas_frame)
                    art.area = area
                    art.root_placed = False
                elif node.id in owners:
                    wire = owners[node.id]
                    area = single_area(project, result.outlets[wire.source, wire.outlet], "area")
                    art.canvas_frame = express_within(project.areas.resolve_checked(area), art.canvas_frame)
                    art.area = area
                    art.root_placed = False
                outputs[key] = art
        if node.kind == "field":
            for key, field, v in value.items():
                if field in fields.setdefault(key, {}):
                    raise ValueError("Two graph outputs drive the same field")
                fields[key][field] = v
    for key, values in fields.items():
        if key not in project.artworks:
            raise ValueError("Set block field requires Block Text")
        base = original.get(key) or project.artworks.get(key)
        if (
            base.kind != TEXT
            or base.merged
            or base.members[0].text_options.get("font") != "Helvetica"
        ):
            raise ValueError("Set block field requires Block Text")
        art = deepcopy(base)
        member = art.members[0]
        if "text" in values:
            text = values["text"]
            if not text.strip() or len(text) > 2048:
                raise ValueError("Block Text requires 1–2048 characters")
            member.raw_text = text
        if "hatch_angle" in values:
            angle = values["hatch_angle"]
            if not -180 <= angle <= 180:
                raise ValueError("Hatch angle must be between −180 and 180")
            member.text_options["hatch_angle"] = angle
        project._lay_out_text(member)
        art.invalidate()
        outputs[key] = art
    return outputs


def effective(project, original, *, preview_errors=None):
    if not project.visual_graph or not project.visual_graph.get("enabled", True):
        return original
    graph = Graph.model_validate(project.visual_graph)
    result = evaluate_project(project, graph, partial=preview_errors is not None)
    if result.errors:
        # The evaluator reports the cause before any downstream blocked inputs.
        for node in graph.nodes:
            if node.id not in result.errors:
                continue
            if any(w.target == node.id and w.source in result.errors for w in graph.wires):
                continue
            affected = {node.id}
            for key in result.errors:
                if any(w.target == key and w.source in affected for w in graph.wires):
                    affected.add(key)
            names = [n.settings.get("name") or n.settings.get("program", {}).get("name") or "Graph drawing"
                     for n in graph.nodes if n.id in affected and n.kind in ("output", "placed_program")]
            component = CATALOG[node.kind].title
            label = " / ".join(names + [component])
            preview_errors.append(f"{label}: {result.errors[node.id]}")
        graph = graph.model_copy(update={"nodes": [n for n in graph.nodes if n.id in result.values]})
    return {**original, **project_outputs(project, graph, result, original)}


def catalog():
    return {
        k: {
            **asdict(v),
            "version": CURRENT[k],
            "outputs": {
                "result": v.output,
                **v.extra_outputs,
            },
        }
        for k, v in CATALOG.items()
    }


def read_definition(raw):
    return upgrade(Graph.model_validate(raw))


def saved_definition(graph):
    """Save concrete defaults so later tool presets only affect newly added nodes."""
    versioned = upgrade(graph)
    result = versioned.model_dump()
    for node in result["nodes"]:
        component = CATALOG[node["kind"]]
        node["settings"] = {**deepcopy(component.defaults), **node["settings"]}
    return result
