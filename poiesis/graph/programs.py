"""Portable graph sources, immutable library revisions and per-placement bindings."""
from graphlib import CycleError, TopologicalSorter
import json
import sqlite3
from contextlib import closing
from uuid import uuid4

from .. import store
from .model import CATALOG, Graph, compatible
from .versions import upgrade

INPUT_KINDS = {"slider", "panel", "capture", "xy"}


def definition(raw):
    graph = upgrade(Graph.model_validate(raw)).model_copy(deep=True)
    outputs = [node for node in graph.nodes if node.kind == "output"]
    if len(outputs) != 1:
        raise ValueError("A graph program needs one Canvas output")
    output = outputs[0].id
    if not any(w.target == output and w.port == "ink" for w in graph.wires):
        raise ValueError("Wire the program ink to Canvas output")
    area = next((w.source for w in graph.wires if w.target == output and w.port == "area"), None)
    if area and not any(n.id == area and n.kind == "capture" for n in graph.nodes):
        raise ValueError("Connect a captured placement area directly to the output area")
    nodes = {n.id: n for n in graph.nodes}
    if len(nodes) != len(graph.nodes):
        raise ValueError("Component IDs must be unique")
    ports = {key: {} for key in nodes}
    for wire in graph.wires:
        if wire.source not in nodes or wire.target not in nodes:
            raise ValueError("A wire refers to a missing component")
        target = CATALOG[nodes[wire.target].kind]
        source = CATALOG[nodes[wire.source].kind]
        outputs = {"result": source.output, **source.extra_outputs}
        if wire.port not in target.inputs or wire.outlet not in outputs or wire.port in ports[wire.target]:
            raise ValueError("A wire needs a valid output and unique input")
        if not compatible(outputs[wire.outlet], target.inputs[wire.port]):
            raise ValueError("Incompatible wire at "+wire.target)
        ports[wire.target][wire.port] = wire.source
    try:
        TopologicalSorter({key:set(inputs.values()) for key,inputs in ports.items()}).prepare()
    except CycleError as exc:
        raise ValueError("The program contains a feedback loop") from exc
    for n in graph.nodes:
        spec = CATALOG[n.kind]
        if n.settings.keys() - spec.defaults.keys():
            raise ValueError("Unknown setting on "+n.id)
        if spec.inputs.keys() - set(spec.optional) - ports[n.id].keys():
            raise ValueError("Connect the required inputs on "+n.id)
        if n.kind in {"field", "variable", "placed_program"}:
            raise ValueError("Programs use read-only inputs. Replace " + n.kind + " before publishing")
        if n.input_name and n.kind not in INPUT_KINDS:
            raise ValueError("Expose a slider, text panel, XY pad, or captured element")
        if n.kind == "capture":
            if n.id != area and not n.input_name:
                raise ValueError("Expose each captured source as a program input")
            n.settings["ids"] = []
    return graph, output, area


def bind(raw, area, values):
    graph, output, destination = definition(raw)
    for n in graph.nodes:
        if n.id == destination:
            n.settings["ids"] = [area]
        elif n.input_name and n.id in values:
            value = values[n.id]
            if n.kind == "capture":
                n.settings["ids"] = [value]
            elif n.kind == "xy":
                if not isinstance(value,list) or len(value)!=2:
                    raise ValueError("Choose X and Y for "+n.input_name)
                n.settings.update(x=value[0], y=value[1])
            else:
                n.settings["value"] = value
    return graph, output, destination


def library():
    path = store.projects_dir() / ".graph-programs.sqlite3"
    path.parent.mkdir(parents=True,exist_ok=True)
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.execute("CREATE TABLE IF NOT EXISTS programs (id TEXT, version INTEGER, name TEXT, graph TEXT, PRIMARY KEY(id,version))")
    return db


def list_programs():
    with closing(library()) as db:
        return [dict(row) for row in db.execute("SELECT id,name,version FROM programs p WHERE version=(SELECT MAX(version) FROM programs WHERE id=p.id) ORDER BY name")]


def read_program(key):
    with closing(library()) as db:
        row = db.execute("SELECT * FROM programs WHERE id=? ORDER BY version DESC LIMIT 1",(key,)).fetchone()
        if row is None:
            raise ValueError("Unknown graph program")
        return {**dict(row), "graph":json.loads(row["graph"])}


def publish(raw, name, key, base_version):
    from .studio import saved_definition
    graph, _, _ = definition(raw)
    graph = saved_definition(graph)
    name = name.strip()
    if not name:
        raise ValueError("Name the program")
    with closing(library()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if key:
            row = db.execute("SELECT MAX(version) FROM programs WHERE id=?", (key,)).fetchone()
            if row[0] is None or row[0] != base_version:
                raise ValueError("The library version changed. Reopen it or save as new.")
        else:
            key, base_version = uuid4().hex, 0
        version = base_version+1
        db.execute("INSERT INTO programs VALUES(?,?,?,?)",(key,version,name,json.dumps(graph)))
    return dict(id=key,version=version,name=name,graph=graph)
