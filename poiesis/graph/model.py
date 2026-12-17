"""Saved graph schema, component ports, and typed path-addressed values."""

from dataclasses import dataclass, field
from graphlib import CycleError, TopologicalSorter
from typing import Annotated, Literal

from pydantic import Field, FiniteFloat, JsonValue, StringConstraints, model_validator

from ..variables import Spec

Key = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,80}$")]


class Node(Spec):
    id: Key
    kind: Key
    input_name: str = Field("", max_length=120)
    version: int = Field(1, ge=1)
    position: tuple[FiniteFloat, FiniteFloat] = (0, 0)
    settings: dict[str, JsonValue] = Field(default_factory=dict)


class Wire(Spec):
    source: Key
    outlet: Key = "result"
    target: Key
    port: Key


class Group(Spec):
    id: Key
    caption: Annotated[str, StringConstraints(strip_whitespace=True, max_length=240)] = ""
    members: list[Key] = Field(min_length=1, max_length=512, description="Direct component or subgroup IDs")


class Graph(Spec):
    version: Literal[1] = 1
    enabled: bool = True
    nodes: list[Node] = Field(default_factory=list, max_length=256)
    wires: list[Wire] = Field(default_factory=list, max_length=1024)
    groups: list[Group] = Field(default_factory=list, max_length=256)

    @model_validator(mode="after")
    def valid_groups(self):
        if not self.groups:
            return self
        ids = {n.id for n in self.nodes}
        for group in self.groups:
            if group.id in ids:
                raise ValueError("Group IDs must be unique across components and groups")
            ids.add(group.id)
        owned = set()
        for group in self.groups:
            for member in group.members:
                if member not in ids:
                    raise ValueError("A group member is missing")
                if member in owned:
                    raise ValueError("A member can belong directly to only one group")
                owned.add(member)
        try:
            TopologicalSorter({g.id: g.members for g in self.groups}).prepare()
        except CycleError as exc:
            raise ValueError("Groups cannot contain themselves or their ancestors") from exc
        return self


@dataclass(frozen=True)
class Data:
    kind: str
    branches: tuple
    frame: tuple | None = None  # Physical footprint of ink when supplied by its source.

    @classmethod
    def single(cls, kind, items):
        return cls(kind, (((0,), tuple(items)),))

    def with_branches(self, branches):
        return Data(self.kind, tuple(branches), self.frame)

    def items(self):
        return tuple(x for _, items in self.branches for x in items)


@dataclass(frozen=True)
class Component:
    title: str
    inputs: dict
    output: str
    defaults: dict
    optional: tuple = ()
    extra_outputs: dict = field(default_factory=dict)
    labels: dict = field(default_factory=dict)


def compatible(source, target):
    return "any" in (source, target) or bool(set(source.split("|")) & set(target.split("|")))


CATALOG = {
    "xy": Component(
        "XY pad",
        {},
        "number",
        {"x": 0.5, "y": 0.5},
        extra_outputs={"y": "number"},
        labels={"result": "X", "y": "Y"},
    ),
    "slider": Component(
        "Number slider", {}, "number", {"value": 1, "min": -10, "max": 10}
    ),
    "photo_sample": Component(
        "Sample photo", {"photo":"element|image", "x":"number", "y":"number"},
        "number", {}, ("x","y"), labels={"result":"Brightness"},
    ),
    "readout": Component("Panel", {"value": "any"}, "any", {}, ("value",)),
    "panel": Component("Text panel", {}, "text", {"value": "TEST"}),
    "variable": Component("Canvas variable", {}, "any", {"scope": None, "name": ""}),
    "capture": Component("Capture elements", {}, "element", {"ids": []}),
    "python": Component(
        "Python calculation", {"x": "any", "y": "any"}, "any", {"code": "x * 2"}, ("y",)
    ),
    "tree_python": Component(
        "Python tree", {"x": "any", "y": "any"}, "any", {"code": "flatten(x)"}, ("y",)
    ),
    "item": Component(
        "List item", {"data": "any", "index": "number"}, "any", {}, ("index",)
    ),
    "branch": Component(
        "Tree branch", {"data": "any", "index": "number"}, "any", {}, ("index",)
    ),
    "negate": Component("Negate", {"value": "number"}, "number", {}),
    "field": Component(
        "Set block field",
        {"elements": "element", "value": "any"},
        "assignment",
        {"field": "text"},
    ),
    "wording": Component("Original text", {"elements": "element"}, "text", {}),
    "ink": Component("Element strokes", {"elements": "element"}, "ink", {}),
    "contents": Component("Container drawings", {"containers": "element"}, "element", {}),
    "map_ink": Component(
        "Map strokes between areas",
        {"ink": "ink", "source": "element", "destination": "element"},
        "ink", {},
    ),
    "move": Component(
        "Move strokes",
        {"ink": "ink", "x": "number", "y": "number"},
        "ink",
        {},
        ("x", "y"),
    ),
    "copies": Component(
        "Duplicate strokes",
        {"ink": "ink", "count": "number", "x": "number", "y": "number"},
        "ink",
        {},
        ("count", "x", "y"),
    ),
    "split": Component(
        "Split strokes",
        {"ink": "ink", "cutters": "ink"},
        "ink",
        {},
        extra_outputs={"count": "number"},
        labels={"count": "Piece count"},
    ),
    "draw": Component(
        "Draw on result", {"reference": "ink"}, "ink", {"strokes": []}, ("reference",)
    ),
    "merge": Component("Merge", {"a": "any", "b": "any"}, "any", {}),
    "flatten": Component("Flatten", {"data": "any"}, "any", {}),
    "graft": Component("Graft", {"data": "any"}, "any", {}),
    "simplify": Component("Simplify", {"data": "any"}, "any", {}),
    "placed_program": Component("Graph program", {}, "ink", {"program": {}, "area": "", "values": {}}),
    "output": Component(
        "Canvas output", {"ink": "ink", "area": "element"}, "ink",
        {"name": "Graph drawing"}, ("area",),
    ),
}


# Settings with numeric defaults are also wireable. A wire takes precedence.
PHOTO_STYLES = {
    "waves": ("Squiggle lines", {"spacing_mm": 3., "waves_amplitude": .98 * .7, "density": 1., "contrast": 1.}),
    "stipple": ("Stipple", {"spacing_mm": 3., "density": 1., "contrast": 1.}),
    "spiral": ("Spiral", {"spacing_mm": 3., "spiral_amplitude": .9 * .7, "wavelength_mm": 1.,
                          "spiral_center_x": .5, "spiral_center_y": .5, "contrast": 1.}),
    "scribble": ("Continuous scribble", {"spacing_mm": 3., "smoothness": 0., "density": 1., "contrast": 1.}),
}
EFFECT_TITLES = {"fluted_glass": "Fluted glass", "warp": "Warp", "grid": "Grid shuffle",
                 "perlin": "Perlin noise", "crop": "Crop"}
PARAM_LABELS = {"spacing_mm": "Spacing (mm)", "waves_amplitude": "Wave amplitude", "spiral_amplitude": "Wave amplitude",
                "spiral_center_x": "Center X", "spiral_center_y": "Center Y", "wavelength_mm": "Wavelength (mm)",
                "scale_mm": "Scale (mm)", "amplitude_x_mm": "X amplitude (mm)", "amplitude_y_mm": "Y amplitude (mm)",
                "gap_mm": "Gap (mm)", "ior": "Refractive index", "subdivisions_x": "X subdivisions",
                "subdivisions_y": "Y subdivisions", "cols": "Columns"}

def media_component(title, port, accepts, output, defaults):
    numbers = {key: "number" for key, value in defaults.items() if type(value) in (int, float)}
    labels = {key: PARAM_LABELS.get(key, key.capitalize()) for key in defaults}
    return Component(title, {port: accepts, **numbers}, output, defaults, tuple(numbers),
                     labels={**labels, port: "Photo" if port == "photo" else "Photo or strokes",
                             "result": "Strokes" if output == "ink" else "Result"})

def media_catalog():
    from ..effects import validate_stack

    nodes = {"element_image": Component("Element image", {"elements": "element"}, "image", {})}
    for style, (title, defaults) in PHOTO_STYLES.items():
        nodes["photo_" + style] = media_component(
            title, "photo", "element|image", "ink", {**defaults, "polarity": "dark_on_light"})
    for kind, title in EFFECT_TITLES.items():
        fx, = validate_stack([{"type": kind, "id": "preset"}])
        defaults = {k: v for k, v in fx.items() if k not in ("type", "enabled", "id")}
        if kind == "grid":
            defaults["seed"] = 0
            defaults["order"] = []  # Identity for any dimensions until explicitly shuffled.
        nodes["fx_" + kind] = media_component(title, "source", "element|ink|image", "ink|image", defaults)
    return nodes


CATALOG.update(media_catalog())
