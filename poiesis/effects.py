"""Non-destructive operations on pen paths in an owner's oriented frame."""
from __future__ import annotations

import math
import random
from itertools import chain

from . import fluted_glass
from .geometry import EffectPointLimit, clip_to_quad, invert_quad, map_quad_uv, quad_mean_extent, sample_curve

MAX_EFFECTS = 32
MAX_GRID = 100
MAX_POINTS = 2_000_000
EPS = 1e-10


def validate_stack(stack):
    """Validate without modifying the input. Return canonical parameters for storage."""
    if not isinstance(stack, list) or len(stack) > MAX_EFFECTS:
        raise ValueError(f"an effects stack must be a list of at most {MAX_EFFECTS} effects")
    result, ids = [], set()
    for effect in stack:
        if not isinstance(effect, dict):
            raise ValueError("each effect needs an id and type")
        key = effect.get("id")
        if not isinstance(key, str) or not key.strip() or len(key) > 128 or key in ids:
            raise ValueError("each effect in this stack must have a unique id")
        ids.add(key)
        kind = effect.get("type")
        enabled = effect.get("enabled", True)
        if not isinstance(enabled, bool):
            raise ValueError("enabled must be true or false")
        item = {"id": key, "type": kind, "enabled": enabled}
        if kind == "grid":
            rows, cols = effect.get("rows", 3), effect.get("cols", 3)
            if any(type(n) is not int or not 1 <= n <= MAX_GRID for n in (rows, cols)):
                raise ValueError(f"rows and columns must be whole numbers from 1 to {MAX_GRID}")
            cells = list(range(rows * cols))
            order = effect.get("order", cells)
            if (not isinstance(order, list) or len(order) != len(cells)
                    or any(type(i) is not int for i in order) or sorted(order) != cells):
                raise ValueError("the grid must contain each cell exactly once")
            item.update(rows=rows, cols=cols, order=list(order))
        elif kind == "warp":
            axis = effect.get("axis", "y")
            if axis not in ("x", "y"):
                raise ValueError("warp axis must be x or y")
            item.update(axis=axis, amount=_number(effect, "amount", .1, -1, 1),
                        waves=_number(effect, "waves", 1, .25, 8))
        elif kind == "fluted_glass":
            if "pitch_mm" in effect:
                if "subdivisions_x" in effect or "subdivisions_y" in effect:
                    raise ValueError("Choose either subdivisions or legacy pitch")
                item["pitch_mm"] = _number(effect, "pitch_mm", 5, 1, 20)
            else:
                for key, default in (("subdivisions_x", 12), ("subdivisions_y", 8)):
                    count = effect.get(key, default)
                    if type(count) is not int or not 1 <= count <= MAX_GRID:
                        raise ValueError(f"{key} must be a whole number from 1 to {MAX_GRID}")
                    item[key] = count
            item.update(gap_mm=_number(effect, "gap_mm", 12, 0, 100),
                        ior=_number(effect, "ior", 1.52, 1, 1.8))
        elif kind == "perlin":
            seed = effect.get("seed", 0)
            if type(seed) is not int or not 0 <= seed <= 65535:
                raise ValueError("seed must be a whole number from 0 to 65535")
            item.update(scale_mm=_number(effect, "scale_mm", 15, .1, 10000),
                        amplitude_x_mm=_number(effect, "amplitude_x_mm", 2, 0, 1000),
                        amplitude_y_mm=_number(effect, "amplitude_y_mm", 2, 0, 1000),
                        seed=seed)
        elif kind == "crop":
            for edge, default in (("left", .1), ("top", .1), ("right", .9), ("bottom", .9)):
                item[edge] = _number(effect, edge, default, 0, 1)
            if item["left"] >= item["right"] or item["top"] >= item["bottom"]:
                raise ValueError("the crop needs a positive width and height")
        else:
            raise ValueError("unknown effect type")
        result.append(item)
    return result


def _number(effect, key, default, low, high):
    v = effect.get(key, default)
    if type(v) not in (float, int) or not low <= v <= high:
        raise ValueError(f"{key} must be between {low} and {high}")
    return v


def subquad(quad, left, top, right, bottom):
    return tuple(map_quad_uv(quad, u, v) for u, v in
                 ((left, top), (right, top), (right, bottom), (left, bottom)))


def _lerp(a, b, t):
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)


def _cross(a, b):
    return a[0] * b[1] - a[1] * b[0]


def _grid_intervals(a, b, boundaries):
    """Break a straight machine-space segment at the finite grid edges it crosses."""
    delta = (b[0] - a[0], b[1] - a[1])
    cuts = [0., 1.]
    for start, edge in boundaries:
        det = _cross(delta, edge)
        if abs(det) < 1e-16:
            continue
        offset = (start[0] - a[0], start[1] - a[1])
        t = _cross(offset, edge) / det
        if EPS < t < 1 - EPS and -EPS <= _cross(offset, delta) / det <= 1 + EPS:
            cuts.append(t)
    cuts.sort()
    return [(left, right) for left, right in zip(cuts, cuts[1:]) if right - left > EPS]


def _grid(lines, quad, effect):
    rows, cols, order = effect["rows"], effect["cols"], effect["order"]
    if all(i == source for i, source in enumerate(order)):
        return lines
    shifts = {}
    for dest, source in enumerate(order):
        shifts[source] = ((dest % cols - source % cols) / cols,
                          (dest // cols - source // cols) / rows)

    tl, tr, br, bl = quad
    across = (tr[0] - tl[0], tr[1] - tl[1])
    down = (bl[0] - tl[0], bl[1] - tl[1])
    det = _cross(across, down)
    affine = det != 0 and all(abs(tl[i] - tr[i] + br[i] - bl[i]) < 1e-10 for i in (0, 1))

    def cell(point):
        if affine:
            offset = (point[0] - tl[0], point[1] - tl[1])
            uv = (_cross(offset, down) / det, _cross(across, offset) / det)
        else:
            uv = invert_quad(quad, point)
        if uv is None or any(s < -EPS or s > 1 + EPS for s in uv):
            return None
        # A path lying on a divider belongs to exactly one cell.
        col = min(cols - 1, max(0, math.floor(uv[0] * cols + EPS)))
        row = min(rows - 1, max(0, math.floor(uv[1] * rows + EPS)))
        return row * cols + col

    def edge(u0, v0, u1, v1):
        start, end = map_quad_uv(quad, u0, v0), map_quad_uv(quad, u1, v1)
        return start, (end[0] - start[0], end[1] - start[1])

    vertical = [edge(i / cols, 0, i / cols, 1) for i in range(cols + 1)]
    horizontal = [edge(0, i / rows, 1, i / rows) for i in range(rows + 1)]
    boundaries = vertical + horizontal

    def crossed_edges(start, end):
        if start is None or end is None:
            return boundaries
        # Every divider is straight throughout the convex frame. A segment
        # with both ends inside can only cross dividers between their cells.
        c0, c1 = sorted((start % cols, end % cols))
        r0, r1 = sorted((start // cols, end // cols))
        return chain(vertical[c0 + 1:c1 + 1], horizontal[r0 + 1:r1 + 1])

    def move(p, shift):
        if shift == (0., 0.):
            return p
        if affine:
            return (p[0] + across[0] * shift[0] + down[0] * shift[1],
                    p[1] + across[1] * shift[0] + down[1] * shift[1])
        u, v = invert_quad(quad, p)
        return map_quad_uv(quad, u + shift[0], v + shift[1])

    out, count = [], 0
    for line in lines:
        if len(line) < 2:
            continue
        start_cell = cell(line[0])
        run, last_shift = [], None
        for a, b in zip(line, line[1:]):
            if a == b:
                continue
            end_cell = cell(b)
            # Each cell is convex. Already-sampled curves usually stay inside
            # one cell for many segments, so they need no intersection tests.
            if start_cell is not None and start_cell == end_cell:
                pieces = [(a, b, shifts[start_cell])]
            else:
                pieces = []
                for t0, t1 in _grid_intervals(a, b, crossed_edges(start_cell, end_cell)):
                    inside = cell(_lerp(a, b, (t0 + t1) / 2))
                    shift = shifts.get(inside, (0., 0.))
                    first = _lerp(a, b, t0)
                    if pieces and pieces[-1][2] == shift:
                        first = pieces.pop()[0]
                    pieces.append((first, _lerp(a, b, t1), shift))
            start_cell = end_cell
            for first, last, shift in pieces:
                if shift != last_shift:
                    if run:
                        out.append(run)
                    run = [move(first, shift)]
                    last_shift = shift
                    count += 1
                if affine or shift == (0., 0.):
                    run.append(move(last, shift))
                    count += 1
                else:
                    # Moving a diagonal from one keystoned cell into another
                    # can bow it. Preserve that curve to plotter tolerance.
                    arc = sample_curve(lambda t: move(_lerp(first, last, t), shift), .002)
                    run.extend(arc[1:])
                    count += len(arc) - 1
                if count > MAX_POINTS:
                    raise EffectPointLimit("Grid shuffle produced too many points. Use fewer cells.")
        if run:
            out.append(run)
    return out


def _warp(lines, quad, effect):
    amount, waves = effect["amount"], effect["waves"]
    if amount == 0:
        return lines
    axis = 0 if effect["axis"] == "x" else 1
    # Sample straight source strokes too. A line spanning a whole cycle has
    # zero displacement at both ends AND at its midpoint.
    extent = quad_mean_extent(quad)[axis]
    samples_per_cycle = max(16, math.ceil(math.tau * math.sqrt(abs(amount) * extent / .016)))
    out, count = [], 0
    for line in lines:
        if not line:
            continue
        run = []
        last_uv = None
        for index, point in enumerate(line):
            uv = invert_quad(quad, point)
            steps = 1
            if last_uv is not None and uv is not None:
                span = abs(uv[1 - axis] - last_uv[1 - axis])
                steps = max(1, math.ceil(span * waves * samples_per_cycle))
            count += steps
            if count > MAX_POINTS:
                raise EffectPointLimit("Warp produced too many points. Reduce the wave count or amount.")
            for step in range(1, steps + 1):
                if step == steps:
                    p, coords = point, uv
                else:
                    p = _lerp(line[index - 1], point, step / steps)
                    coords = invert_quad(quad, p)
                if coords is None:
                    run.append(p)
                else:
                    offset = amount * math.sin(math.tau * waves * coords[1 - axis])
                    u, v = coords
                    run.append(map_quad_uv(quad, u + offset, v) if axis == 0
                               else map_quad_uv(quad, u, v + offset))
            last_uv = uv
        out.append(run)
    return out


# Unit gradients on the axes and diagonals of the 2-D noise lattice.
_DIAG = math.sqrt(.5)
_GRADIENTS = ((1, 0), (-1, 0), (0, 1), (0, -1),
              (_DIAG, _DIAG), (-_DIAG, _DIAG), (_DIAG, -_DIAG), (-_DIAG, -_DIAG))


def _noise_field(rng, vectorized=False):
    perm = list(range(256))
    rng.shuffle(perm)
    perm *= 2

    floor = math.floor
    gradients = _GRADIENTS
    if vectorized:
        import numpy as np
        perm = np.asarray(perm)
        gradients = np.asarray(gradients).T
        def floor(value):
            return np.floor(value).astype(int)

    def sample(x, y):
        ix, iy = floor(x), floor(y)
        x, y = x - ix, y - iy
        ix, iy = ix & 255, iy & 255
        u = x*x*x*(x*(x*6 - 15) + 10)
        v = y*y*y*(y*(y*6 - 15) + 10)
        def dot(i, j):
            index = perm[perm[ix+i] + iy+j] & 7
            gx, gy = gradients[:,index] if vectorized else gradients[index]
            return gx*(x-i) + gy*(y-j)
        top = (1-u)*dot(0, 0) + u*dot(1, 0)
        bottom = (1-u)*dot(0, 1) + u*dot(1, 1)
        return (1-v)*top + v*bottom
    return sample


def _perlin(lines, quad, effect):
    ax, ay = (effect[k] / 25.4 for k in ("amplitude_x_mm", "amplitude_y_mm"))
    scale = effect["scale_mm"] / 25.4
    if not (ax or ay):
        return lines
    origin, right, _, bottom = quad
    length = math.dist(origin, right)
    if length <= EPS:
        return lines
    ux, uy = (right[0]-origin[0])/length, (right[1]-origin[1])/length
    vx, vy = -uy, ux
    if vx*(bottom[0]-origin[0]) + vy*(bottom[1]-origin[1]) < 0:
        vx, vy = -vx, -vy
    rng = random.Random(effect["seed"])
    noise_x, noise_y = _noise_field(rng), _noise_field(rng)

    def move(p):
        dx, dy = p[0]-origin[0], p[1]-origin[1]
        x, y = (dx*ux + dy*uy)/scale, (dx*vx + dy*vy)/scale
        a = ax*noise_x(x, y) if ax else 0.
        b = ay*noise_y(x, y) if ay else 0.
        return p[0]+a*ux+b*vx, p[1]+a*uy+b*vy

    # Resolve the field even on SVG segments with only two source vertices.
    spacing = scale / max(8, math.ceil(math.sqrt(max(ax, ay) / .001)))
    out, count = [], 0
    for line in lines:
        if not line:
            continue
        run = [move(line[0])]
        count += 1
        for a, b in zip(line, line[1:]):
            steps = max(1, math.ceil(math.dist(a, b)/spacing))
            count += steps
            if count > MAX_POINTS:
                raise EffectPointLimit("Perlin noise produced too many points. Increase spatial scale or reduce amplitude.")
            run.extend(move(_lerp(a, b, i/steps)) for i in range(1, steps))
            run.append(move(b))
        out.append(run)
    return out


def apply_stack(lines, quad, stack):
    for effect in stack:
        if not effect["enabled"] or not lines:
            continue
        if effect["type"] == "grid":
            lines = _grid(lines, quad, effect)
        elif effect["type"] == "fluted_glass":
            lines = fluted_glass.distort(lines, quad, effect, MAX_POINTS)
        elif effect["type"] == "perlin":
            lines = _perlin(lines, quad, effect)
        elif effect["type"] == "warp":
            lines = _warp(lines, quad, effect)
        else:
            frame = subquad(quad, effect["left"], effect["top"], effect["right"], effect["bottom"])
            lines = clip_to_quad(lines, frame)
    return lines
