"""Editable fret window with independent grid, marker, label and pen layers."""
import math
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import _bootstrap
_bootstrap.freshen()
from _fretboard.stroke_text import text

NAME = "Fretboard matrix"
SPACE = "area-local"
CACHEABLE = False  # Preserve pen assignments alongside freshly generated strokes.
NOTES = "C Db D Eb E F Gb G Ab A Bb B".split()
DEGREES = "1 b2 2 b3 3 4 b5 5 b6 6 b7 7".split()
COLORS = "#FF0000 #AA7733 #EEBB00 #007744 #44CC66 #2299DD #EE7700 #0055BB #6644AA #BB77FF #AA2255 #FF66AA".split()
PARAMS = [
    dict(key="rows", type="int", label="Strings / rows", default=4, min=1, max=48),
    dict(key="tuning", type="string", label="Tuning · low to high", default="E A D G"),
    dict(key="first_fret", type="int", label="First fret", min=0, max=96, default=0),
    dict(key="last_fret", type="int", label="Last fret", min=0, max=96, default=9),
    dict(key="root", type="choice", label="Root", default="C", choices=[[n,n] for n in NOTES]),
    dict(key="markers", type="choice", label="Markers", default="all",
         choices=[["all","All"],["selected","Selected positions"],["none","None"]]),
    dict(key="positions", type="string", label="Positions", default=""),
    dict(key="labels", type="choice", label="Labels", default="intervals",
         choices=[["intervals","Intervals"],["notes","Notes"],["blank","Blank"]]),
    dict(key="colors", type="bool", label="Interval colors", default=True),
    dict(key="grid", type="bool", label="Strings and frets", default=True),
]


class Drawing(list):
    """Pen runs follow drawing order, one per visible ink."""
    def __init__(self):
        super().__init__()
        self.pen_runs = []


def tuning(value, rows):
    result = []
    for name in value.replace(",", " ").split()[:rows]:
        if name[0].upper() not in NOTES or name[1:] not in ("", "#", "b"):
            raise ValueError("Use note names such as E, F# or Bb.")
        result.append((NOTES.index(name[0].upper()) + {"":0, "#":1, "b":-1}[name[1:]]) % 12)
    while len(result) < rows:
        result.append((result[-1]+5)%12 if result else 4)
    return result


def generate(p, ctx):
    columns = p.last_fret - p.first_fret + 1
    if columns < 1:
        raise ValueError("Last fret must be at or above the first fret.")
    pitches = tuning(p.tuning, p.rows)
    selected = set(p.positions.split())
    dx, dy = ctx.width/columns, ctx.height/p.rows
    radius = .37*min(dx, dy)
    grid = []
    inks = [[] for _ in NOTES]
    if p.grid:
        grid.extend([[(i*dx, 0), (i*dx, ctx.height)] for i in range(columns+1)])
    for row, pitch in enumerate(pitches):
        y = (p.rows-row-.5)*dy
        start = 0
        for col in range(columns):
            fret = p.first_fret + col
            if p.markers == "none" or (p.markers == "selected" and f"{row}:{fret}" not in selected):
                continue
            x = dx*(col+.5)
            if p.grid:
                grid.append([(start,y),(x-radius,y)])
                start = x+radius
            note = (pitch+fret)%12
            index = (note-NOTES.index(p.root))%12
            ink = inks[index]
            circle = [(x+radius*math.cos(i*math.tau/40), y+radius*math.sin(i*math.tau/40)) for i in range(40)]
            ink.append(circle + circle[:1])
            if p.labels != "blank":
                label = NOTES[note] if p.labels == "notes" else DEGREES[index]
                ink.extend(text(label, x, y, radius*(.94 if len(label)==1 else .69),
                                anchor="middle", baseline="middle"))
        if p.grid:
            grid.append([(start,y),(ctx.width,y)])
    if not grid and not any(inks):
        raise ValueError("No markers in this window. Show strings and frets or select visible markers.")
    drawing = Drawing()
    for color, lines in zip(["#000000"]+COLORS, [grid]+inks):
        if lines:
            drawing.extend(lines)
            if p.colors:
                drawing.pen_runs.append([color, len(lines)])
    return drawing
