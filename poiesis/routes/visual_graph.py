"""Read and evaluate draft graphs without affecting a saved composition."""

from base64 import b64encode
from io import BytesIO

from pydantic import Field, FiniteFloat

from .. import planning, script_preview, variables
from ..graph import media, readouts
from ..graph import studio as visual
from ..graph.model import Graph
from ..project import Project
from ._common import bad, guard, state


class LiveValue(variables.InputRef):
    value: FiniteFloat | str


class Preview(Graph):
    # Gestures may preview control values before the canvas commits them.
    variable_values: list[LiveValue] = Field(default_factory=list, max_length=256)


class Publication(variables.Spec):
    name: str = Field(min_length=1,max_length=120)
    graph: Graph
    id: str | None = None
    base_version: int = 0


def register(app, target, active, check_revision):
    from ..graph import programs

    @app.get("/api/graph-programs")
    def graph_programs():
        return programs.list_programs()

    @app.get("/api/graph-programs/{key}")
    def graph_program(key: str):
        return guard(programs.read_program,key)

    @app.post("/api/graph-programs")
    def publish_graph(body: Publication):
        return guard(programs.publish,body.graph,body.name,body.id,body.base_version)

    @app.get("/api/projects/{slug}/visual-graph")
    def read_graph(slug: str):
        path = target(slug)
        revision = check_revision(path, None)
        project = active(path) or guard(Project.load, path)
        graph = (
            guard(visual.read_definition, project.visual_graph)
            if project.visual_graph
            else None
        )
        check_revision(path, revision)
        return {"graph": graph, "revision": revision}

    @app.get("/api/visual-graph/components")
    def graph_components():
        return visual.catalog()

    @app.post("/api/projects/{slug}/visual-graph/preview")
    def preview_graph(
        slug: str,
        graph: Preview,
        inspect: str = "",
        base_revision: str | None = None,
        readouts_only: bool = False,
        placement_area: str = "",
    ):
        path = target(slug)
        revision = check_revision(path, base_revision)
        project = active(path) or guard(Project.load, path)
        if readouts_only:
            graph = readouts.ancestors(graph)
        overrides = {(v.scope, v.name): v.value for v in graph.variable_values}
        result = guard(
            visual.evaluate_project,
            project,
            graph,
            partial=True,
            variable_values=overrides,
        )
        panels = {
            n.id: readouts.display(result.values[n.id], project)
            for n in graph.nodes
            if n.kind == "readout" and n.id in result.values
        }
        if readouts_only:
            check_revision(path, revision)
            return {"readouts": panels}

        summaries = {
            key: {
                "type": v.kind,
                "branches": [
                    {"path": p, "count": len(items)} for p, items in v.branches
                ],
                "sample": list(v.items()[:8]) if v.kind not in ("ink", "image") else [],
            }
            for key, v in result.values.items()
        }
        selected = result.values.get(inspect)
        thumbnail = None
        if selected and selected.kind == "image" and selected.items():
            raster = guard(media.as_raster, project, selected.items()[0]).copy()
            raster.thumbnail((320, 320))
            stream = BytesIO()
            raster.save(stream, format="PNG")
            thumbnail = "data:image/png;base64," + b64encode(stream.getvalue()).decode()
        # Incomplete independent components may be present during authoring.
        outputs = graph.model_copy(
            update={"nodes": [n for n in graph.nodes if n.id in result.values]}
        )
        baseline = (
            guard(script_preview.scripted_artworks, project)
            if any(n.kind == "field" for n in outputs.nodes)
            else {}
        )
        effective = guard(visual.project_outputs, project, outputs, result, baseline)
        if placement_area:
            if placement_area not in project.areas:
                raise bad(ValueError("Choose a valid placement area"))
            effective = {}
            for n in outputs.nodes:
                if n.kind != "output":
                    continue
                local = not any(w.target == n.id and w.port == "area" for w in graph.wires)
                lines = guard(visual.placement_ink, project, placement_area, result.values[n.id].items(), local=local)
                art = visual.ink_artwork("graph-output-"+n.id, "Program preview", lines)
                if art:
                    effective[art.id] = art
        pieces = []
        for art in effective.values():
            quad = project.areas.resolve_checked(art.area) if art.area else visual.UNIT
            pieces.append(
                guard(
                    planning.canvas_piece,
                    art,
                    quad,
                    project.path,
                    project.areas,
                    state().settings.travel,
                )
            )
        check_revision(path, revision)
        return {
            "revision": revision,
            "errors": result.errors,
            "executed": result.executed,
            "values": summaries,
            "readouts": panels,
            "image_preview": thumbnail,
            "ink": selected.items() if selected and selected.kind == "ink" else [],
            "pieces": pieces,
        }
