"""Continuous scribble reconstructed from the pen path in AxiDraw's Woolf.svg.

The AxiDraw guide credits ScribbleDraw for the stock portrait on page 89.
The SVG gives us the step geometry. Direction selection here is Poiesis's own.
https://cdn.evilmadscientist.com/dl/ad/public/AxiDraw_Guide_v571.pdf#page=89
"""
import math
import random
from functools import lru_cache

from PIL import Image, ImageFilter


# Woolf's ink follows one chain. In its exported coordinates, a step has radius
# ten and lands at an integer point, so small variations in length are expected.
RADIUS = 10
DIRECTION_COUNT = 56
MAX_STEPS = 32_000


@lru_cache(maxsize=12)
def _directions(stride):
    """Precompute candidate endpoints and the five tone samples along each segment."""
    rays = []
    for i in range(DIRECTION_COUNT):
        angle = math.tau * i / DIRECTION_COUNT
        dx, dy = round(RADIUS * math.cos(angle)), round(RADIUS * math.sin(angle))
        offsets = []
        for py in range(2):
            for px in range(2):
                offsets.append(tuple(((py + round(dy * t)) // 2) * stride + (px + round(dx * t)) // 2
                                     for t in (.15, .35, .55, .75, .95)))
        rays.append((dx, dy, offsets))
    return rays


def _ink_map(pixels, tone_curve):
    """Distribute an ink budget over the framed source, reserving its highlights."""
    tones = [round(255 * max(0, (tone - .075) / .925)**1.04) for tone in tone_curve]
    tone_map = pixels.point(tones).tobytes()
    ink_budget = sum(tone_map)
    # Preserve highlights when the surrounding shadows are nearly finished.
    # A clear patch is expensive to cross even after nearby ink is spent.
    residual = [value - max(0, 32 - value) * 1.5 for value in tone_map]
    candidates = [i for i, value in enumerate(residual) if value > 0]
    if not candidates:
        # High-key scans can have detail entirely inside the highlight range.
        # Give them a sparse walk, while an empty white frame stays empty.
        faint_tones = [round(255 * tone ** 1.55) for tone in tone_curve]
        residual = list(pixels.point(faint_tones).tobytes())
        candidates = [i for i, value in enumerate(residual) if value]
        if not candidates:
            return residual, [], 0
        ink_budget = sum(residual)

    return residual, candidates, ink_budget


def _round_turns(path, amount):
    """Trim adjoining lines equally and join with tangent quadratic arcs.

    Each arc lies inside its three source vertices. Half a step is the
    maximum trim, so adjacent arcs can meet but never overlap along a step.
    """
    if not amount or len(path) < 3:
        return path
    trim = amount * .5
    result = [path[0]]
    for i in range(1, len(path) - 1):
        x, y = path[i]
        ax, ay = path[i - 1]
        bx, by = path[i + 1]
        ux, uy = trim * (ax - x), trim * (ay - y)
        vx, vy = trim * (bx - x), trim * (by - y)
        if i == 1 or amount < 1:
            result.append((x + ux, y + uy))
        # Maximum midpoint error falls quadratically with subdivision.
        # Aim for 0.04 mm, bounding the point count even on long plots.
        error = math.hypot(ux + vx, uy + vy) / 4
        segments = min(9, max(1, math.ceil(math.sqrt(error * 25.4 / .04))))
        for j in range(1, segments + 1):
            t = j / segments
            a, b = (1 - t)**2, t*t
            result.append((x + a*ux + b*vx, y + a*uy + b*vy))
    result.append(path[-1])
    return result


def render_scribble(image, pitch, opts):
    """Guide one pen through remaining image darkness and debit ink along each stroke."""
    width, height = image.right - image.left, image.bottom - image.top
    step = min(pitch, .45 * max(width, height))
    unit = step / RADIUS
    xmax, ymax = math.floor(width / unit), math.floor(height / unit)
    cols, rows = xmax // 2 + 1, ymax // 2 + 1
    source_edges = (
        ((image.left - image.x) * image.iw / image.w, image.iw),
        ((image.top - image.y) * image.ih / image.h, image.ih),
        ((image.right - image.x) * image.iw / image.w, image.iw),
        ((image.bottom - image.y) * image.ih / image.h, image.ih),
    )
    box = tuple(max(0.0, min(limit, coord)) for coord, limit in source_edges)
    pixels = image.source.resize((cols, rows), Image.Resampling.BILINEAR, box=box)
    residual, candidates, ink_budget = _ink_map(pixels, image.tones)
    if not candidates:
        return []

    rng = random.Random(662)
    # Density sets the total pen distance. Each pass consumes its share of
    # local tone, so neighboring shadows receive fresh passes throughout a plot.
    base_steps = min(MAX_STEPS / 2, ink_budget * .64 / 255)
    steps = max(1, round(base_steps * opts["density"]))
    debit = max(1, round(ink_budget / (steps * 5)))
    center_ink = round(debit * .52)
    side_ink = max(1, round((debit - center_ink) / 4))
    rays = _directions(cols)
    count = len(rays)
    start = max(rng.choices(candidates, k=min(len(candidates), 128)), key=residual.__getitem__)
    x, y = 2 * (start % cols), 2 * (start // cols)
    path = [(image.left + x * unit, image.top + y * unit)]
    heading = rng.randrange(count)
    # Favor following a facial contour over cutting across its light/dark edge.
    guide = pixels.filter(ImageFilter.GaussianBlur(1))
    luminance = guide.tobytes()
    turn_cost = [52 * ((turn - count * .15) / (count * .27))**2
                 for turn in range(count // 2 + 1)]
    smooth = opts.get("smoothness", 0.)
    # Prefer a continuing bend over a rapid left-right zigzag. Keep tone
    # and edge guidance dominant, and allow sharp turns at the boundary.
    momentum = 0.
    goal = None
    for _ in range(steps):
        origin = (y // 2) * cols + x // 2
        parity = (y % 2) * 2 + x % 2
        best, best_score = None, -math.inf
        best_ink = 0
        # Include the cardinal directions even on a very thin frame. Rotate
        # the other samples at each step so the drawing has no preferred axis.
        phase = rng.randrange(3)
        choices = range(phase, count, 3)
        if min(xmax, ymax) < 2 * RADIUS:
            choices = set(choices).union((0, count // 4, count // 2, 3 * count // 4))
        if goal:
            gx, gy = goal[0] - x, goal[1] - y
            goal_scale = 420 / (RADIUS * max(1.0, math.hypot(gx, gy)))
        for k in choices:
            dx, dy, offsets = rays[k]
            nx, ny = x + dx, y + dy
            if not (0 <= nx <= xmax and 0 <= ny <= ymax):
                continue
            a, b, c, d, e = offsets[parity]
            ink = (residual[origin + a] + residual[origin + b] + residual[origin + c]
                   + residual[origin + d] + residual[origin + e])
            turn = abs(k - heading)
            turn = min(turn, count - turn)
            # The stock turns about 54 degrees at the median, in either direction.
            score = ink + rng.uniform(0, 35) - turn_cost[turn]
            if smooth:
                signed = (k - heading + count // 2) % count - count // 2
                score -= smooth * 150 * ((signed - momentum) / (count * .22))**2
            variation = abs(luminance[origin + a] - luminance[origin + e])
            score -= 4 * variation
            if goal:
                score += goal_scale * (gx * dx + gy * dy)
            if score > best_score:
                best, best_score, best_ink = k, score, ink
        if best is None:
            break
        if goal is None and best_ink < 35:
            # Steer toward a patch with remaining tone when the pen runs out
            # locally. Travel there at the same step length, with the pen down.
            sampled = rng.choices(candidates, k=80)
            dest = max(sampled, key=lambda i: residual[i] -
                       .07 * math.hypot(2 * (i % cols) - x, 2 * (i // cols) - y))
            if residual[dest] > 10:
                goal = (2 * (dest % cols), 2 * (dest // cols))
        dx, dy, offsets = rays[best]
        for offset in offsets[parity]:
            i = origin + offset
            residual[i] = max(-160, residual[i] - center_ink)
            if i >= cols and i < (rows - 1) * cols and i % cols not in (0, cols - 1):
                for neighbor in (i - cols, i + cols, i - 1, i + 1):
                    residual[neighbor] = max(-160, residual[neighbor] - side_ink)
        if smooth:
            bend = (best - heading + count // 2) % count - count // 2
            momentum = .45 * momentum + .55 * bend
        x, y, heading = x + dx, y + dy, best
        if goal and math.hypot(goal[0] - x, goal[1] - y) < 1.6 * RADIUS:
            goal = None
        path.append((image.left + x * unit, image.top + y * unit))
    return [_round_turns(path, smooth)] if len(path) >= 2 else []
