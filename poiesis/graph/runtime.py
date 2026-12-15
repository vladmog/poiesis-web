"""Dependency evaluation independent of Studio, rendering, and graph layout."""

import json
from collections import OrderedDict
from dataclasses import dataclass
from functools import partial as bind
from graphlib import CycleError, TopologicalSorter
from hashlib import sha256
from threading import RLock

from .components import MAX_POINTS, component_outputs
from .model import CATALOG, compatible


MAX_ITEMS = 250_000


def encoded(value):
    return json.dumps(
        value, sort_keys=True, allow_nan=False, separators=(",", ":")
    ).encode()


def digest(value):
    return sha256(encoded(value)).hexdigest()


@dataclass
class Evaluation:
    values: dict
    outlets: dict
    executed: list
    errors: dict


class Cache:
    """Content-addressed entries are safe across drafts, undo and concurrent previews."""

    def __init__(self, limit=48 * 1024 * 1024):
        self.entries = OrderedDict()
        self.bytes = 0
        self.limit = limit
        self.lock = RLock()

    def run(self, key, compute):
        with self.lock:
            old = self.entries.get(key)
            if old is not None:
                self.entries.move_to_end(key)
                return old[0], False
        outputs = {}
        size = 512
        for port, data in compute().items():
            if sum(len(xs) for _, xs in data.branches) > MAX_ITEMS or (
                data.kind == "ink"
                and sum(len(line) for _, xs in data.branches for line in xs)
                > MAX_POINTS
            ):
                raise ValueError("Result exceeds the component size limit")
            payload = encoded((data.kind, data.branches, data.frame))
            outputs[port] = (data, sha256(payload).hexdigest())
            size += len(payload) * 6
        with self.lock:
            if key not in self.entries and size <= self.limit:
                while self.entries and self.bytes + size > self.limit:
                    self.bytes -= self.entries.popitem(last=False)[1][1]
                self.entries[key] = outputs, size
                self.bytes += size
        return outputs, True


def evaluate(graph, resolve, cache, *, partial=False):
    from .versions import upgrade

    graph = upgrade(graph)
    nodes = {n.id: n for n in graph.nodes}
    if len(nodes) != len(graph.nodes):
        raise ValueError("Component IDs must be unique")
    ports = {key: {} for key in nodes}
    for node in nodes.values():
        if node.kind not in CATALOG:
            raise ValueError(f"Unknown component {node.kind}")
    for w in graph.wires:
        if w.target not in nodes or w.source not in nodes:
            raise ValueError("A wire refers to a missing component")
        if (
            w.port not in CATALOG[nodes[w.target].kind].inputs
            or w.port in ports[w.target]
        ):
            raise ValueError("A wire needs a unique destination input")
        ports[w.target][w.port] = (w.source, w.outlet)
    try:
        order = tuple(
            TopologicalSorter(
                {k: {source for source, _ in v.values()} for k, v in ports.items()}
            ).static_order()
        )
    except CycleError as exc:
        raise ValueError("A wire would create a feedback loop") from exc
    values, stamps, errors, ran = {}, {}, {}, []
    outlets = {}
    for key in order:
        node = nodes[key]
        component = CATALOG[node.kind]
        try:
            if node.settings.keys() - component.defaults.keys():
                raise ValueError("Unknown component setting")
            cfg = {**component.defaults, **node.settings}
            inputs = {}
            for port, kind in component.inputs.items():
                source = ports[key].get(port)
                if source is None and port in component.optional:
                    continue
                if source is None or source[0] in errors:
                    raise ValueError(f"Connect a valid {port} input")
                if source not in outlets:
                    raise ValueError(f"Unknown output {source[1]}")
                value = outlets[source]
                if not compatible(value.kind, kind):
                    raise ValueError(f"{port} expects {kind}, received {value.kind}")
                inputs[port] = value
            dependencies, external = resolve(node.kind, cfg, inputs)
            signature = digest(
                (
                    node.kind,
                    node.version,
                    cfg,
                    dependencies,
                    {p: stamps[src] for p, src in ports[key].items()},
                )
            )
            result, changed = cache.run(
                signature, bind(component_outputs, node.kind, cfg, inputs, external)
            )
            for name, (data, stamp) in result.items():
                outlets[key, name] = data
                stamps[key, name] = stamp
            values[key] = outlets[key, "result"]
            if changed:
                ran.append(key)
        except (ValueError, TypeError, KeyError, ArithmeticError) as exc:
            errors[key] = str(exc)
            if not partial:
                raise ValueError(f"{component.title} ({key}): {exc}") from exc
    return Evaluation(values, outlets, ran, errors)
