"""Pure components. Coordinates are in document inches. Ink items are strokes."""

import itertools
from math import isfinite

from shapely import LineString, Point
from shapely.ops import unary_union

from .. import variables
from ..geometry import invert_quad, map_quad_uv, sample_curve
from .model import Data

MAX_POINTS = 550_000


def number(v):
    if type(v) not in (int, float) or not isfinite(v) or abs(v) > 1e8:
        raise ValueError("Expected a finite number within document range")
    return v


def strokes(lines):
    if (
        not isinstance(lines, (list, tuple))
        or sum(len(line) for line in lines) > MAX_POINTS
    ):
        raise ValueError("Drawing exceeds point limit")
    out = []
    for line in lines:
        coords = tuple((number(x), number(y)) for x, y in line)
        if len(coords) == 1:
            x, y = coords[0]
            coords += ((x + 0.0001, y),)
        if coords:
            out.append(coords)
    return tuple(out)


def paired(a, b):
    """Longest-list matching. Repeat the last branch/item on the shorter side."""
    if not a.branches or not b.branches:
        return
    master = a if len(a.branches) >= len(b.branches) else b
    for i, (path, _) in enumerate(master.branches):
        x = a.branches[min(i, len(a.branches) - 1)][1]
        y = b.branches[min(i, len(b.branches) - 1)][1]
        yield (
            path,
            tuple(
                (x[min(j, len(x) - 1)], y[min(j, len(y) - 1)])
                for j in range(max(len(x), len(y)))
            )
            if x and y
            else (),
        )


def mapped(data, kind, fn):
    return Data(kind, tuple((p, tuple(fn(x) for x in xs)) for p, xs in data.branches))


def map_ink(ink, source, destination):
    # Rectangular and rotated frames preserve straight segments.
    affine = all(
        abs(q[0][i] - q[1][i] + q[2][i] - q[3][i]) < 1e-12
        for q in (source, destination) for i in (0, 1)
    )

    def project(point):
        uv = invert_quad(source, point)
        if uv is None:
            raise ValueError("Cannot map this stroke through the source frame")
        return map_quad_uv(destination, *uv)

    def line(points):
        if affine:
            return tuple(map(project, points))
        result = [project(points[0])]
        for a, b in itertools.pairwise(points):
            def at(t):
                return project((a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])))
            result.extend(sample_curve(at, 0.002)[1:])
            if len(result) > MAX_POINTS:
                raise ValueError("Mapped stroke exceeds the point limit")
        return tuple(result)

    return Data("ink", tuple((p, tuple(line(points) for points in lines))
                             for p, lines in ink.branches), destination)


def one(inputs, key, default):
    if key not in inputs:
        return default
    items = inputs[key].items()
    if len(items) != 1:
        raise ValueError(f"{key} expects one value")
    return number(items[0])


def cut_lines(data, cutters):
    # Split individual straight segments so self-intersections and repeated
    # visits to the same coordinate retain their original traversal order.
    segments = [LineString(line) for line in cutters.items() if len(line) >= 2]
    if not segments:
        return data
    blade = unary_union(segments)

    def cuts(line):
        run = [line[0]]
        for a, b in itertools.pairwise(line):
            if a == b:
                continue
            segment = LineString((a, b))
            hit = segment.intersection(blade)

            def points(shape):
                if shape.is_empty:
                    return []
                if hasattr(shape, "geoms"):
                    return [pt for piece in shape.geoms for pt in points(piece)]
                return list(shape.coords)

            sites = sorted(
                {(segment.project(Point(pt)), tuple(pt)) for pt in points(hit)}
            )
            for _, pt in sites:
                if pt != run[-1]:
                    run.append(pt)
                if len(run) > 1:
                    yield tuple(run)
                run = [pt]
            if b != run[-1]:
                run.append(b)
        if len(run) > 1:
            yield tuple(run)

    return data.with_branches((p, tuple(part for line in lines for part in cuts(line)))
                              for p, lines in data.branches)


def calculate(kind, cfg, inputs, external):
    if kind == "xy":
        if not all(0 <= number(cfg[axis]) <= 1 for axis in ("x", "y")):
            raise ValueError("XY coordinates must be between zero and one")
        return Data.single("number", [cfg["x"]])
    if kind == "slider":
        value = number(cfg["value"])
        if not number(cfg["min"]) <= value <= number(cfg["max"]):
            raise ValueError("Slider value must be within its range")
        return Data.single("number", [value])
    if kind == "element_image" or kind.startswith(("fx_", "photo_")):
        return external()
    if kind == "readout":
        return inputs.get("value", Data("any", ()))
    if kind == "panel":
        if not isinstance(cfg["value"], str):
            raise ValueError("Enter text for the panel")
        return Data.single("text", [variables.checked(cfg["value"])])
    if kind == "capture":
        return Data.single("element", external)
    if kind == "contents":
        return external
    if kind == "map_ink":
        return map_ink(inputs["ink"], *external)
    if kind == "variable":
        return Data.single(
            "text" if isinstance(external, str) else "number", [external]
        )
    if kind == "wording":
        return mapped(inputs["elements"], "text", lambda key: external[key])
    if kind == "ink":
        return external()
    if kind == "tree_python":
        from .python_node import run

        return run(cfg["code"], inputs, calculate)
    if kind in ("item", "branch"):
        data = inputs["data"]
        index = one(inputs, "index", 0)
        if index != int(index):
            raise ValueError("Index must be an integer")
        i = int(index)
        if kind == "branch":
            return (
                data.with_branches([data.branches[i]])
                if -len(data.branches) <= i < len(data.branches)
                else data.with_branches(())
            )
        return data.with_branches((p, (xs[i],) if -len(xs) <= i < len(xs) else ())
                                  for p, xs in data.branches)
    if kind == "negate":
        return mapped(inputs["value"], "number", lambda x: -number(x))
    if kind == "python":
        pairs = paired(inputs["x"], inputs.get("y", Data.single("number", [0])))

        def expr(x, y):
            def lookup(name):
                if name not in ("x", "y"):
                    raise ValueError(f"Unknown input {name}")
                return x if name == "x" else y

            return variables.compute(cfg["code"], lookup)

        branches = tuple((p, tuple(expr(x, y) for x, y in items)) for p, items in pairs)
        kinds = {
            "text" if isinstance(v, str) else "number" for _, xs in branches for v in xs
        }
        if len(kinds) > 1:
            raise ValueError("Python results must share a type")
        return Data(next(iter(kinds), "number"), branches)
    if kind == "field":
        field = cfg["field"]
        if field not in ("text", "hatch_angle"):
            raise ValueError("Choose Text or Hatch angle")
        expected = "text" if field == "text" else "number"
        if inputs["value"].kind != expected:
            raise ValueError(f"{field} requires {expected}")
        return Data(
            "assignment",
            tuple(
                (p, tuple((key, field, v) for key, v in items))
                for p, items in paired(inputs["elements"], inputs["value"])
            ),
        )
    if kind == "draw":
        branches = dict(inputs["reference"].branches) if "reference" in inputs else {}
        branches[(0,)] = branches.get((0,), ()) + strokes(cfg["strokes"])
        return Data("ink", tuple(sorted(branches.items())))
    if kind in ("move", "copies"):
        data = inputs["ink"]
        dx, dy = one(inputs, "x", 1 if kind == "copies" else 0), one(inputs, "y", 0)
        n = one(inputs, "count", 2) if kind == "copies" else 1
        if (
            n != int(n)
            or not 0 <= n <= 256
            or n * sum(map(len, data.items())) > MAX_POINTS
        ):
            raise ValueError("Use 0–256 copies within the drawing point limit")
        groups = []
        for p, lines in data.branches:
            for i in range(int(n)):
                k = i if kind == "copies" else 1
                groups.append(
                    (
                        (*p, i) if kind == "copies" else p,
                        tuple(
                            tuple((x + k * dx, y + k * dy) for x, y in line)
                            for line in lines
                        ),
                    )
                )
        frame = data.frame
        if frame and kind == "move":
            frame = tuple((x + dx, y + dy) for x, y in frame)
        elif n != 1:
            frame = None
        return Data("ink", tuple(groups), frame)
    if kind == "split":
        return cut_lines(inputs["ink"], inputs["cutters"])
    if kind == "placed_program":
        return external
    if kind == "output":
        return inputs["ink"]
    if kind == "merge":
        a, b = inputs["a"], inputs["b"]
        if a.kind != b.kind:
            raise ValueError("Merge requires matching types")
        branches = dict(a.branches)
        for p, items in b.branches:
            branches[p] = branches.get(p, ()) + items
        return Data(a.kind, tuple(sorted(branches.items())), a.frame if a.frame == b.frame else None)
    data = inputs["data"]
    if kind == "flatten":
        return data.with_branches([((0,), data.items())])
    if kind == "graft":
        return data.with_branches(((*p, i), (item,))
                                  for p, items in data.branches for i, item in enumerate(items))
    if kind != "simplify":
        raise ValueError(f"Unknown operation {kind}")
    paths = [p for p, _ in data.branches]
    shared = {
        i
        for i in range(min(map(len, paths), default=0))
        if len({p[i] for p in paths}) == 1
    }
    simplified = tuple(
        (tuple(v for i, v in enumerate(p) if i not in shared) or (0,), xs)
        for p, xs in data.branches
    )
    return data.with_branches(simplified) if len(dict(simplified)) == len(paths) else data


def component_outputs(kind, cfg, inputs, external):
    result = calculate(kind, cfg, inputs, external)
    outputs = {"result": result}
    if kind == "split":
        outputs["count"] = Data.single(
            "number", [sum(len(items) for _, items in result.branches)]
        )
    if kind == "xy":
        outputs["y"] = Data.single("number", [cfg["y"]])
    return outputs
