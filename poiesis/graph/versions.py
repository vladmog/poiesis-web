"""Upgrade a working copy. Reading or evaluating never rewrites the saved asset.

A migration handles exactly one component revision. It may rewrite both ends
of incident wires, move settings, or pin old defaults. An absent migration
fails closed, so unfamiliar data can never be silently stamped as current.
"""

from .model import CATALOG


def draw_v1_to_v2(node, wires):
    for wire in wires:
        if wire.target == node.id and wire.port == "ink":
            wire.port = "reference"


CURRENT = {kind: 1 for kind in CATALOG}
CURRENT["draw"] = 2
MIGRATIONS = {("draw", 1): draw_v1_to_v2}


def upgrade(graph):
    for node in graph.nodes:
        latest = CURRENT.get(node.kind)
        if latest is None or node.version > latest:
            raise ValueError(
                f"{node.kind} version {node.version} needs a compatible Studio version"
            )
    if all(node.version == CURRENT[node.kind] for node in graph.nodes):
        return graph
    result = graph.model_copy(deep=True)
    for node in result.nodes:
        while node.version < CURRENT[node.kind]:
            migrate = MIGRATIONS.get((node.kind, node.version))
            if migrate is None:
                raise ValueError(
                    f"Missing migration for {node.kind} version {node.version}"
                )
            migrate(node, result.wires)
            node.version += 1
    return result
