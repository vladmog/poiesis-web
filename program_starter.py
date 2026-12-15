"""A field of waves. Change its parameters and see the drawing update."""
import math

NAME = "Wave field"
DESCRIPTION = "A flowing field of lines, shaped by amplitude, frequency, and phase."
SPACE = "fitted"
PARAMS = [
    {"key": "lines", "type": "int", "label": "Lines", "default": 32, "min": 2, "max": 100},
    {"key": "amplitude", "type": "float", "label": "Amplitude", "default": 0.08, "min": 0, "max": 0.18, "step": 0.005},
    {"key": "frequency", "type": "float", "label": "Frequency", "default": 2, "min": 0.5, "max": 8, "step": 0.1},
    {"key": "phase", "type": "float", "label": "Phase", "default": 0, "min": 0, "max": 6.28, "step": 0.05},
]


def generate(p, ctx):
    lines = []
    for row in range(p.lines):
        y = 0.2 + 0.6 * row / (p.lines - 1)
        points = []
        for col in range(201):
            x = col / 200
            envelope = math.sin(math.pi * x) ** 2
            offset = p.amplitude * envelope * math.sin(x * math.tau * p.frequency + row * 0.16 + p.phase)
            points.append((x, y + offset))
        lines.append(points)
    return lines
