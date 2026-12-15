"""An Archimedean spiral, drawn in a unit square and placed like any drawing."""

NAME = "Spiral"
SPACE = "fitted"

PARAMS = [
    {"key": "turns", "type": "float", "label": "Turns", "default": 8.0,
     "min": 0.5, "max": 60.0, "step": 0.5},
    {"key": "points", "type": "int", "label": "Smoothness", "default": 900,
     "min": 32, "max": 20000,
     "hint": "Points around the whole spiral. Curves are drawn as short lines."},
    {"key": "squash", "type": "float", "label": "Squash", "default": 1.0,
     "min": 0.1, "max": 3.0, "step": 0.05},
]


def generate(p, ctx):
    """A fitted generator draws in a 1x1 square and is scaled to the area after.

    It is told nothing about the drawing area, which is exactly what lets the
    ordinary fit, alignment and margin controls place it like an imported SVG.
    """
    import math

    cx = cy = 0.5
    r = 0.5
    pts = []
    n = max(2, p.points)
    for i in range(n):
        t = i / (n - 1)
        a = t * p.turns * 2 * math.pi
        pts.append((cx + r * t * math.cos(a),
                    cy + r * t * math.sin(a) * p.squash))
    return [pts]
