"""Calculate project script output on copies of the authored Block Text drawings."""
import ast
import json
from copy import deepcopy
from math import dist

from pydantic import Field, model_validator

from . import planning, variables
from .geometry import invert_quad, map_quad_uv

FIELDS = ("text", "hatch_angle", "offset_x_mm")
UNIT = ((0., 0.), (1., 0.), (1., 1.), (0., 1.))


class ScriptSource(variables.Spec):
    paper: str | None = Field(None, description="Native paper ID. blocks contains descendant Block Text drawings in plot order.")
    drawings: list[str] | None = Field(None, min_length=1, max_length=128, description="Alternative to paper: native Block Text IDs across papers, in loop order.")
    python: str = Field(min_length=1, max_length=8192)

    @model_validator(mode="after")
    def check_target(self):
        if bool(self.paper) == bool(self.drawings):
            raise ValueError("Choose either one paper or a list of Block Text drawings")
        if self.drawings and len(set(self.drawings)) != len(self.drawings):
            raise ValueError("Each selected drawing must appear once")
        return self


class SavedScript(ScriptSource):
    enabled: bool


class PreviewRequest(ScriptSource):
    base_revision: str | None = None


def evaluate(source, original, inputs, trace=None):
    """Interpret assignments and a bounded loop; values are scalars or drawing references."""
    fields = deepcopy(original)
    local = {}
    bindings = {}
    line = 1
    loop_line = None
    local_lines = {}
    binding_lines = {}
    inputs_read = set()

    def drawing(node):
        if isinstance(node, ast.Name) and node.id in bindings:
            if trace is not None:
                inputs_read.add(binding_lines[node.id])
            return bindings[node.id]
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "drawing":
            if not node.keywords and len(node.args) == 1:
                key = expr(node.args[0])
                if key in fields:
                    return key
            raise ValueError("Choose a Block Text drawing included in the script target")
        raise ValueError("Use the loop drawing or drawing(\"id\")")

    def expr(node):
        if trace is not None:
            inputs_read.add(node.lineno)
        if isinstance(node, ast.Attribute) and node.attr in FIELDS:
            if isinstance(node.value, ast.Attribute) and node.value.attr == "base":
                return original[drawing(node.value.value)][node.attr]
            aid = drawing(node.value)
            if trace is not None:
                earlier = trace.get(aid, {}).get(node.attr)
                if earlier:
                    inputs_read.update(earlier["lines"])
            return fields[aid][node.attr]
        if isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], (ast.Eq, ast.NotEq)):
            equal = expr(node.left) == expr(node.comparators[0])
            return equal if isinstance(node.ops[0], ast.Eq) else not equal
        if isinstance(node, ast.IfExp):
            return expr(node.body if expr(node.test) else node.orelse)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "var":
            args = [expr(a) for a in node.args]
            if not node.keywords and len(args) in (1, 2):
                key = (args[1] if len(args) == 2 else None, args[0])
                if key in inputs:
                    return inputs[key]
            raise ValueError('Use var("name") or var("name", "scope ID") for a saved variable')
        if isinstance(node, ast.Name):
            if node.id not in local:
                raise ValueError(f"Unknown name: {node.id}")
            if trace is not None:
                inputs_read.update(local_lines.get(node.id, ()))
            return local[node.id]
        return variables.scalar(node, expr)

    def assign(stmt):
        nonlocal line
        line = stmt.lineno
        if not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1:
            raise ValueError("Use an assignment inside the loop")
        target = stmt.targets[0]
        if trace is not None:
            inputs_read.clear()
            inputs_read.add(line)
            if loop_line is not None:
                inputs_read.add(loop_line)
        value = expr(stmt.value)
        if isinstance(target, ast.Name) and target.id not in ("blocks", "var", "drawing", "enumerate") and target.id not in bindings:
            local[target.id] = value
            if trace is not None:
                local_lines[target.id] = inputs_read.copy()
        elif isinstance(target, ast.Attribute) and target.attr in FIELDS:
            aid = drawing(target.value)
            fields[aid][target.attr] = value
            if trace is not None:
                trace.setdefault(aid, {})[target.attr] = dict(
                    line=line, lines=sorted(inputs_read), base=original[aid][target.attr], value=value)
        else:
            raise ValueError("Assign a local value, text, hatch_angle, or offset_x_mm")

    try:
        tree = ast.parse(source)
        if not tree.body or sum(1 for _ in ast.walk(tree)) > 500:
            raise ValueError("Use a nonempty preview script of up to 500 syntax nodes")
        for stmt in tree.body:
            line = stmt.lineno
            if not isinstance(stmt, ast.For):
                assign(stmt)
                continue
            if stmt.orelse:
                raise ValueError("Loop else is unsupported")
            iterable, target, index = stmt.iter, stmt.target, None
            if isinstance(iterable, ast.Call) and isinstance(iterable.func, ast.Name) and iterable.func.id == "enumerate":
                if iterable.keywords or len(iterable.args) != 1 or not isinstance(target, ast.Tuple) or len(target.elts) != 2:
                    raise ValueError("Use for index, block in enumerate(blocks)")
                index, target = target.elts
                iterable = iterable.args[0]
            if not (isinstance(target, ast.Name) and isinstance(iterable, ast.Name) and iterable.id == "blocks"
                    and (index is None or isinstance(index, ast.Name))):
                raise ValueError("Loop over blocks or enumerate(blocks)")
            loop_line = stmt.lineno
            for i, aid in enumerate(fields):
                bindings[target.id] = aid
                if trace is not None:
                    binding_lines[target.id] = loop_line
                if index:
                    local[index.id] = i
                    if trace is not None:
                        local_lines[index.id] = {loop_line}
                for body in stmt.body:
                    if not isinstance(body, ast.Pass):
                        assign(body)
            loop_line = None
        return fields
    except (SyntaxError, TypeError, ValueError, ArithmeticError, RecursionError) as exc:
        raise ValueError(f"Line {getattr(exc, 'lineno', None) or line}: {exc}") from exc


def calculated_blocks(project, request, *, allow_empty=False, trace=None):
    eligible = {a.id: a for a in project.artworks.ordered() if a.area and a.kind == "text"
                and not a.merged and a.members[0].text_options.get("font") == "Helvetica"}
    if request.drawings:
        if any(key not in eligible for key in request.drawings):
            raise ValueError("A selected Block Text drawing is unavailable. Choose drawings again.")
        arts = [eligible[key] for key in request.drawings]
    else:
        paper = project.areas.get(request.paper)
        if (paper.kind or ("region" if paper.parent else "paper")) != "paper":
            raise ValueError("Choose a paper")
        arts = [a for a in eligible.values() if a.area == paper.id or paper.id in project.areas.ancestors(a.area)]
    if not arts and not allow_empty:
        raise ValueError("This paper has no Block Text drawings")
    if len(arts) > 128:
        raise ValueError("Preview supports up to 128 Block Text drawings on one paper")
    inputs, _ = variables.resolve(project, project.variables)
    original = {a.id: dict(text=a.members[0].raw_text, hatch_angle=a.members[0].text_options.get("hatch_angle", 0),
                           offset_x_mm=0.) for a in arts}
    calculated = evaluate(request.python, original, inputs, trace)
    results = []
    for base in arts:
        art = deepcopy(base)
        vals = calculated[art.id]
        if not isinstance(vals["text"], str) or not vals["text"].strip() or len(vals["text"]) > 2048:
            raise ValueError(f"{art.name}: text must contain 1–2048 characters")
        for key, limit in (("hatch_angle", 180), ("offset_x_mm", 2540)):
            if type(vals[key]) not in (int, float) or abs(vals[key]) > limit:
                raise ValueError(f"{art.name}: {key} must be between {-limit} and {limit}")
        quad = project.areas.resolve_checked(art.area)

        member = art.members[0]
        if vals["text"] != original[art.id]["text"] or vals["hatch_angle"] != original[art.id]["hatch_angle"]:
            member.raw_text = vals["text"]
            member.text_options["hatch_angle"] = vals["hatch_angle"]
            project._lay_out_text(member)
            art.invalidate()
        if vals["offset_x_mm"]:
            scale = vals["offset_x_mm"] / (25.4 * dist(quad[0], quad[1]))
            dx, dy = ((b-a)*scale for a, b in zip(quad[0], quad[1]))
            frame = []
            for uv in art.canvas_frame or UNIT:
                x, y = map_quad_uv(quad, *uv)
                pos = invert_quad(quad, (x+dx, y+dy))
                if pos is None or dist(map_quad_uv(quad, *pos), (x+dx, y+dy)) > 1e-6:
                    raise ValueError(f"{art.name}: offset exceeds its placement frame")
                frame.append(pos)
            art.set_placement({"canvas_frame": frame})
        results.append((base, art, original[art.id], vals))
    return results


def scripted_artworks(project, *, allow_empty=True, trace=None):
    script = project.project_script
    if not script or not script["enabled"]:
        return {}
    try:
        rows = calculated_blocks(project, SavedScript.model_validate(script), allow_empty=allow_empty, trace=trace)
    except ValueError as exc:
        raise ValueError(f"Project script: {exc}. Edit or disable the script in Variables.") from exc
    return {art.id: art for _, art, _, _ in rows}


def effective_artworks(project, *, allow_empty=True, trace=None, preview_errors=None):
    from .graph.studio import effective
    original = scripted_artworks(project, allow_empty=allow_empty, trace=trace)
    return effective(project, original, preview_errors=preview_errors)


def preview(project, request, travel):
    drawings = []
    trace = {}
    for base, art, original, result in calculated_blocks(project, request, trace=trace):
        quad = project.areas.resolve_checked(art.area)
        def paths(copy):
            return planning.canvas_piece(copy, quad, project.path, project.areas, travel)["polylines"]
        drawings.append(dict(id=art.id, name=art.name, base=original, result=result,
                             before=paths(deepcopy(base)), after=paths(art)))
    return {"paper": request.paper, "drawings": drawings, "trace": trace}

def wording_graph(project):
    """Offer a lossless conversion for a shared literal feeding a Block Text loop."""
    script = project.project_script
    if not script or not script["enabled"]:
        return None
    source = script["python"]
    module = ast.parse(source)
    loops = [stmt for stmt in module.body if isinstance(stmt, ast.For)]
    if len(loops) != 1:
        return None
    loop = loops[0]
    block = loop.target.elts[-1] if isinstance(loop.target, ast.Tuple) else loop.target
    # Other reads or writes of .text could depend on assignment order.
    uses = [n for n in ast.walk(module) if isinstance(n, ast.Attribute) and n.attr == "text"]
    if len(uses) != 1 or not isinstance(block, ast.Name):
        return None
    target = uses[0]
    stmt = next((s for s in loop.body if isinstance(s, ast.Assign) and s.targets == [target]), None)
    if (not stmt or not isinstance(stmt.value, ast.Name) or not isinstance(target.value, ast.Name)
            or target.value.id != block.id or stmt.lineno != stmt.end_lineno):
        return None
    name = stmt.value.id
    stores = [n for n in ast.walk(module) if isinstance(n, ast.Name) and n.id == name and isinstance(n.ctx, ast.Store)]
    literal = next((s for s in module.body if isinstance(s, ast.Assign) and s.targets == stores
                    and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str)), None)
    if not literal or literal.lineno != literal.end_lineno or literal.lineno >= loop.lineno:
        return None
    # Replacing whole lines is safe only for standalone statements.
    lines = source.splitlines(keepends=True)
    for node in (literal, stmt):
        raw = lines[node.lineno-1].encode()
        if raw[:node.col_offset].strip() or raw[node.end_col_offset:].strip().split(b"#")[0].strip():
            return None
    eligible = [a for a in project.artworks.ordered() if a.area and a.kind == "text" and not a.merged
                and a.members[0].text_options.get("font") == "Helvetica"]
    paper = script.get("paper")
    ids = script.get("drawings") or [a.id for a in eligible if a.area == paper or paper in project.areas.ancestors(a.area)]
    model = deepcopy(project.variables)
    defs = model.setdefault("definitions", [])
    bindings = model.setdefault("bindings", [])
    if not ids or any(b["artwork"] in ids and b["field"] == "text" for b in bindings):
        return None
    occupied = {d["name"] for d in defs if d.get("scope") == paper}
    key = name
    while key in occupied:
        key += "_"
    if len(key) > 48 or not key.isascii() or not key[0].isalpha():
        return None
    defs.append(dict(name=key, scope=paper, type="text", value=literal.value.value))
    bindings.extend(dict(artwork=aid, field="text", scope=paper, name=key) for aid in ids)
    args = ", ".join(json.dumps(s) for s in ([key, paper] if paper else [key]))
    for node, replacement in [(literal, f"{name} = var({args})"), (stmt, "pass")]:
        raw = lines[node.lineno-1].encode()
        lines[node.lineno-1] = (raw[:node.col_offset] + replacement.encode() + raw[node.end_col_offset:]).decode()
    return dict(name=key, scope=paper, value=literal.value.value, drawings=ids,
                variables=model, project_script={**script, "python": "".join(lines)})
