"""Concentric frames stepping inward from the area's corners."""

NAME = "Concentric frames"
SPACE = "area-local"

PARAMS = [
    {"key": "count", "type": "int", "label": "Frames", "default": 12,
     "min": 1, "max": 200},
    {"key": "step", "type": "float", "label": "Inset (in)", "default": 0.15,
     "min": 0.01, "max": 4.0, "step": 0.01},
    {"key": "corners", "type": "choice", "label": "Corners", "default": "square",
     "choices": [["square", "Square"], ["cut", "Cut"]]},
    {"key": "jitter", "type": "float", "label": "Jitter (in)", "default": 0.0,
     "min": 0.0, "max": 0.5, "step": 0.005,
     "hint": "Nudge every corner by up to this much."},
    {"key": "seed", "type": "seed", "label": "Seed", "default": 1},
]


def generate(p, ctx):
    """Return a list of polylines in the area's own inches.

    x runs 0..ctx.width and y runs 0..ctx.height, y down, with (0, 0) at the
    area's top-left corner - so the outermost frame drawn at inset 0 would trace
    the drawing area exactly.
    """
    out = []
    for i in range(p.count):
        d = p.step * (i + 1)
        if d * 2 >= min(ctx.width, ctx.height):
            break                      # nothing left to inset into
        x0, y0 = d, d
        x1, y1 = ctx.width - d, ctx.height - d
        if p.corners == "cut":
            c = min(p.step, (x1 - x0) / 3, (y1 - y0) / 3)
            pts = [(x0 + c, y0), (x1 - c, y0), (x1, y0 + c), (x1, y1 - c),
                   (x1 - c, y1), (x0 + c, y1), (x0, y1 - c), (x0, y0 + c)]
        else:
            pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
        if p.jitter:
            pts = [(x + ctx.rng.uniform(-p.jitter, p.jitter),
                    y + ctx.rng.uniform(-p.jitter, p.jitter)) for x, y in pts]
        out.append(pts + [pts[0]])
    return out


if __name__ == "__main__":
    # A generator imports nothing from the app, so it runs on its own.
    import random
    import types

    ctx = types.SimpleNamespace(width=6.0, height=4.0, rng=random.Random(1))
    params = {p["key"]: p["default"] for p in PARAMS}
    print(len(generate(types.SimpleNamespace(**params), ctx)), "frames")
