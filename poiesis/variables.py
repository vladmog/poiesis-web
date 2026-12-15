"""Typed project controls. Computed values use a small, pure subset of Python."""
import ast
import keyword
import math
import operator
from copy import copy
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StringConstraints

from . import photo_source
from .geometry import quad_mean_extent

Name = Annotated[str, StringConstraints(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,47}$")]
TEXT_LIMITS = {"size_in": (.02, 20), "line_spacing": (.5, 10), "hatch_spacing_mm": (.05, 25),
               "hatch_angle": (-180, 180), "spiral_center_x": (0, 1), "spiral_center_y": (0, 1)}
OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
       ast.Div: operator.truediv, ast.Mod: operator.mod}
FUNCTIONS = {"min": min, "max": max, "abs": abs, "round": round, "sin": math.sin,
             "cos": math.cos, "sqrt": math.sqrt, "radians": math.radians}


class Spec(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Variable(Spec):
    scope: str | None = None
    name: Name
    type: Literal["number", "text"]
    value: FiniteFloat | str = 0.0
    python: str | None = Field(None, max_length=2048)


class Binding(Spec):
    python: str | None = Field(None, max_length=2048, description="Optional per-field Python calculation using the bound variable by name.")
    artwork: str
    field: str
    scope: str | None = None
    name: Name


class InputRef(Spec):
    scope: str | None = None
    name: Name


class PanelInput(Spec):
    kind: Literal["text", "slider", "xy"]
    variable: InputRef
    y: InputRef | None = None
    low: FiniteFloat = 0
    high: FiniteFloat = 100
    y_low: FiniteFloat = 0
    y_high: FiniteFloat = 100


class PanelReadout(Spec):
    kind: Literal["readout"]
    label: str = Field(min_length=1, max_length=80)
    value: FiniteFloat | str


class ParameterGroup(Spec):
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=80)
    x: FiniteFloat
    y: FiniteFloat
    width: FiniteFloat = Field(gt=0)
    height: FiniteFloat = Field(gt=0)
    script_owned: bool = False
    inputs: list[PanelInput | PanelReadout] = Field(default_factory=list, max_length=256)


class Controls(Spec):
    definitions: list[Variable] = Field(default_factory=list, max_length=256)
    bindings: list[Binding] = Field(default_factory=list, max_length=4096)
    groups: list[ParameterGroup] = Field(default_factory=list, max_length=128, description="Canvas parameter panels, positioned and sized in document inches. Inputs reference existing literal variables.")


def scopes(project, scope):
    while scope is not None:
        yield scope
        scope = project.areas.get(scope).parent
    yield None


def checked(value):
    if type(value) is str and len(value) <= 8192:
        return value
    if type(value) in (int, float) and abs(value) <= 1e12 and math.isfinite(value):
        return value
    raise ValueError("Variable result is too large or has an unsupported type")


def scalar(n, expr):
    if isinstance(n, ast.Constant):
        return checked(n.value)
    if isinstance(n, ast.UnaryOp) and isinstance(n.op, (ast.USub, ast.UAdd)):
        x = expr(n.operand)
        return checked(-x if isinstance(n.op, ast.USub) else +x)
    if isinstance(n, ast.BinOp) and type(n.op) in OPS:
        a, b = expr(n.left), expr(n.right)
        if isinstance(a, str) or isinstance(b, str):
            if not (type(a) is type(b) is str and isinstance(n.op, ast.Add)):
                raise ValueError("Text supports concatenation with +")
        return checked(OPS[type(n.op)](a, b))
    if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in FUNCTIONS and not n.keywords:
        return checked(FUNCTIONS[n.func.id](*(expr(arg) for arg in n.args)))
    raise ValueError("Use numbers, text, variable names, arithmetic, or a supported math function")


def compute(source, lookup):
    local = {}

    def expr(n):
        if isinstance(n, ast.Name):
            return local[n.id] if n.id in local else lookup(n.id)
        return scalar(n, expr)

    try:
        tree = ast.parse(source.strip(), mode="exec")
        if sum(1 for _ in ast.walk(tree)) > 200 or not tree.body or not isinstance(tree.body[-1], ast.Expr):
            raise ValueError("End the Python calculation with a result expression")
        for line in tree.body[:-1]:
            if not isinstance(line, ast.Assign) or len(line.targets) != 1 or not isinstance(line.targets[0], ast.Name):
                raise ValueError("Use local assignments followed by a result expression")
            local[line.targets[0].id] = expr(line.value)
        return expr(tree.body[-1].value)
    except (SyntaxError, ArithmeticError, TypeError, RecursionError) as exc:
        raise ValueError(f"Invalid Python calculation: {exc}") from exc


def resolve(project, data, *, overrides=None):
    controls = Controls.model_validate(data)
    defs, values, active = {}, {}, set()
    for d in controls.definitions:
        key = d.scope, d.name
        if d.scope is not None and d.scope not in project.areas:
            raise ValueError("Unknown variable scope")
        if key in defs or keyword.iskeyword(d.name) or d.name in {*FUNCTIONS, "width_in", "height_in", "pi"}:
            raise ValueError(f"Duplicate or reserved variable name: {d.name}")
        defs[key] = d

    if len({g.id for g in controls.groups}) != len(controls.groups):
        raise ValueError("Parameter groups need unique IDs")
    for group in controls.groups:
        for control in group.inputs:
            if control.kind == "readout":
                continue
            if (control.kind == "xy") != bool(control.y) or control.variable == control.y:
                raise ValueError("An XY pad needs two different numeric variables")
            if control.kind != "text" and control.low >= control.high or control.y and control.y_low >= control.y_high:
                raise ValueError("Slider maximum must exceed its minimum")
            for ref in [control.variable, control.y] if control.y else [control.variable]:
                d = defs.get((ref.scope, ref.name))
                if not d or d.python is not None or d.type != ("text" if control.kind == "text" else "number"):
                    raise ValueError("Choose an editable variable of the correct type for this control")

    def read(key):
        if key in values:
            return values[key]
        if key in active:
            raise ValueError(f"Circular variable reference at {key[1]}")
        active.add(key)
        d = defs[key]

        def lookup(name):
            if name == "pi":
                return math.pi
            if d.scope and name in ("width_in", "height_in"):
                return quad_mean_extent(project.areas.resolve_checked(d.scope))[name == "height_in"]
            for scope in scopes(project, d.scope):
                if (scope, name) in defs:
                    return read((scope, name))
            raise ValueError(f"Unknown variable: {name}")

        literal = overrides.get(key, d.value) if overrides else d.value
        v = checked(literal) if d.python is None else compute(d.python, lookup)
        if (d.type == "text") != isinstance(v, str):
            raise ValueError(f"{d.name} needs a {d.type} result")
        values[key] = v
        active.remove(key)
        return v

    for key in defs:
        read(key)
    updates = {}
    for b in controls.bindings:
        key = b.scope, b.name
        art = project.artworks.items.get(b.artwork)
        if not art or art.merged or key not in defs or b.scope not in scopes(project, art.area):
            raise ValueError("Binding needs a drawing and a variable visible from that drawing")
        field = b.field
        v = values[key]
        if b.python:
            def bound_value(name):
                if name == b.name:
                    return values[key]
                raise ValueError(f"Use the bound variable {b.name} in this link formula")
            v = compute(b.python, bound_value)
        changes = updates.setdefault(art.id, {})
        if field in changes:
            raise ValueError("A field can only use one variable")
        limits = (TEXT_LIMITS if art.kind == "text" else photo_source.RANGES if art.kind == "photo" else {})
        if art.kind == "text" and field == "text":
            if not isinstance(v, str) or not v.strip():
                raise ValueError("Drawing text needs a nonempty text variable")
        elif field not in limits or isinstance(v, str) or not limits[field][0] <= v <= limits[field][1]:
            raise ValueError(f"Unsupported field or value outside its range: {field}")
        changes[field] = v
    return values, updates


def apply(project):
    values, updates = resolve(project, project.variables)
    changes = {}
    for aid, fields in updates.items():
        original = project.artworks.get(aid)
        old = original.members[0]
        opts = old.text_options if original.kind == "text" else old.photo_options
        if all((old.raw_text if k == "text" else opts.get(k)) == v for k, v in fields.items()):
            continue
        art = copy(original)
        m = copy(old)
        art.members = [m]
        art._cache = {}
        if art.kind == "photo":
            m.detail = dict(old.detail)
            m.photo_options = photo_source.options(opts, fields)
            quad = project.areas.try_resolve(art.area)[0] if art.area else None
            photo_source.refresh(art, photo_source.frame_quad(art, quad), project.path)
        else:
            m.raw_text = fields.get("text", old.raw_text)
            m.text_options = {**opts, **{k: v for k, v in fields.items() if k != "text"}}
            project._lay_out_text(m)
        changes[aid] = art
    project.artworks.items.update(changes)
    return values


def prune(project):
    data = project.variables
    defs = [d for d in data.get("definitions", []) if d.get("scope") is None or d["scope"] in project.areas]
    keys = {(d.get("scope"), d["name"]) for d in defs}
    links = [b for b in data.get("bindings", []) if (b.get("scope"), b["name"]) in keys
             and b["artwork"] in project.artworks and b.get("scope") in scopes(project, project.artworks.get(b["artwork"]).area)]
    groups = [dict(g, inputs=[i for i in g["inputs"] if i["kind"] == "readout" or all((ref.get("scope"), ref["name"]) in keys
              for ref in (i["variable"], i.get("y")) if ref)]) for g in data.get("groups", [])]
    project.variables = {"definitions": defs, "bindings": links} if defs or links or groups else {}
    if groups:
        project.variables["groups"] = groups


def duplicate(project, area_ids, art_ids):
    data = project.variables
    if not data:
        return
    data["definitions"] += [dict(d, scope=area_ids[d["scope"]]) for d in data["definitions"] if d.get("scope") in area_ids]
    data["bindings"] += [dict(b, artwork=art_ids[b["artwork"]], scope=area_ids.get(b.get("scope"), b.get("scope")))
                         for b in data["bindings"] if b["artwork"] in art_ids]
