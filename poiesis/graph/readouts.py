"""Bound the display work independently of the data carried by a Panel's wire."""

from collections import defaultdict

MAX_ROWS = 128
MAX_CHARS = 16_384


def ancestors(graph):
    parents = defaultdict(list)
    for wire in graph.wires:
        parents[wire.target].append(wire.source)
    pending = [n.id for n in graph.nodes if n.kind == "readout"]
    needed = set()
    while pending:
        key = pending.pop()
        if key not in needed:
            needed.add(key)
            pending.extend(parents[key])
    return graph.model_copy(
        update={
            "nodes": [n for n in graph.nodes if n.id in needed],
            "wires": [w for w in graph.wires if w.target in needed],
        }
    )


def display(data, project):
    def name(key):
        if key in project.artworks:
            return project.artworks.get(key).name
        if key in project.areas:
            return project.areas.get(key).name
        return key

    def describe(item):
        if data.kind == "ink":
            return f"Stroke · {len(item)} points"
        if data.kind == "image":
            return "Image · " + name(item["element"])
        if data.kind == "element":
            return name(item)
        if data.kind == "assignment":
            key, field, value = item
            return f"{name(key)} · {field} = {value}"
        if isinstance(item, float) and item.is_integer():
            return str(int(item))
        return str(item)

    show_paths = len(data.branches) > 1 or any(p != (0,) for p, _ in data.branches)
    rows = []
    remaining = MAX_CHARS

    def entries():
        for path, items in data.branches:
            if show_paths:
                yield "{" + ";".join(map(str, path)) + "}"
            for item in items:
                yield describe(item)

    for entry in entries():
        if len(rows) >= MAX_ROWS or len(entry) > remaining:
            if remaining and len(rows) < MAX_ROWS:
                rows.append(entry[:remaining])
            rows.append("…")
            break
        rows.append(entry)
        remaining -= len(entry) + 1
        remaining = max(0, remaining)
    return "\n".join(rows)
