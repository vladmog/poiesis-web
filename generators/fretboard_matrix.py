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
SPELLINGS = [s.split("/") for s in "1/#7 b2/#1 2/bb3 b3/#2 3/b4 4/#3 b5/#4 5/bb6 b6/#5 6/bb7 b7/#6 7/b1".split()]
COLORS = "#FF0000 #AA7733 #EEBB00 #007744 #44CC66 #2299DD #EE7700 #0055BB #6644AA #BB77FF #AA2255 #FF66AA".split()
PARAMS = [
    dict(key="orientation", type="choice", label="Orientation", default="auto",
         choices=[["auto", "Auto"], ["horizontal", "Horizontal"], ["vertical", "Vertical"]],
         hint="Auto follows the region. Horizontal puts strings in rows, vertical in columns."),
    dict(key="margin_mm", type="float", label="Margin (mm)", default=0,
         min=0, max=50, step=.1, hint="Inset the whole board from all four edges."),
    dict(key="rows", type="int", label="Strings / rows", default=4, min=1, max=48),
    dict(key="tuning", type="string", label="Tuning · low to high", default="E A D G"),
    dict(key="first_fret", type="int", label="First fret", min=0, max=96, default=0),
    dict(key="last_fret", type="int", label="Last fret", min=0, max=96, default=9),
    dict(key="root", type="choice", label="Root", default="C", choices=[[n,n] for n in NOTES]),
    dict(key="markers", type="choice", label="Markers", default="all",
         choices=[["all","All"],["selected","Selected positions"],["none","None"]]),
    dict(key="positions", type="string", label="Positions", default=""),
    dict(key="spellings", type="string", label="Interval spelling (e.g. bb7 #4)", default=""),
    dict(key="uncolored", type="string", label="Uncolored positions", default=""),
    dict(key="labels", type="choice", label="Labels", default="intervals",
         choices=[["intervals","Intervals"],["notes","Notes"],["blank","Blank"]]),
    dict(key="colors", type="bool", label="Interval colors", default=True),
    dict(key="color_style", type="choice", label="Marker color style", default="hatch",
         choices=[["hatch","Hatch"],["ring","Inset ring"]], visible_when={"colors": True}),
    dict(key="clearance_mm", type="float", label="Hatch clearance (mm)", default=.6,
         min=.1, max=2, step=.05, visible_when={"colors": True, "color_style": "hatch"},
         hint="Gap from the lettering and the circle to the colored strokes."),
    dict(key="grid", type="bool", label="Strings and frets", default=True),
    dict(key="fret_guides", type="bool", label="Position dots and nut", default=True,
         visible_when={"grid": True}),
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


def _shadow(a, b, y, gap):
    """Intersect one hatch with a round-ended clearance zone along a glyph stroke."""
    (x0, y0), (x1, y1) = a, b
    if y < min(y0, y1)-gap or y > max(y0, y1)+gap:
        return None
    hits = []
    for u, v in (a, b):
        if abs(y-v) <= gap:
            half = math.sqrt(max(0, gap**2-(y-v)**2))
            hits.extend((u-half, u+half))
    dx, dy = x1-x0, y1-y0
    if dy:
        scale = gap/math.hypot(dx, dy)
        for offset in (-scale, scale):
            t = (y-y0-offset*dx)/dy
            if 0 <= t <= 1:
                hits.append(x0+t*dx-offset*dy)
    return (min(hits), max(hits)) if hits else None


def _hatch(radius, strokes, clearance_mm):
    # Use a 45 degree frame. All distances are in inches.
    k = math.sqrt(.5)
    edges = []
    for line in strokes:
        rotated = [((x-y)*k, (x+y)*k) for x, y in line]
        edges.extend(zip(rotated, rotated[1:]))
    gap = clearance_mm/25.4
    inner = radius - gap
    if inner <= 0:
        return
    pitch = max(.43/25.4, inner/64)
    count = int(inner/pitch)
    for i in range(-count, count+1):
        y = i*pitch
        half = math.sqrt(max(0, inner**2-y**2))
        cuts = sorted(span for a,b in edges if (span := _shadow(a,b,y,gap)))
        left = -half
        for start, end in cuts + [(half, half)]:
            right = min(half, start)
            if right-left > .12/25.4:
                yield [((u+y)*k, (y-u)*k) for u in (left, right)]
            left = max(left, end)
            if left >= half:
                break


def _inlay(x, y, radius):
    """A solid position dot with one continuous pen stroke."""
    turns = max(1, math.ceil(radius*25.4/.24))
    steps = turns*24
    return [(x + radius*min(i/steps, 1)*math.cos(i*math.tau/24),
             y + radius*min(i/steps, 1)*math.sin(i*math.tau/24))
            for i in range(steps+25)]


def generate(p, ctx):
    columns = p.last_fret - p.first_fret + 1
    if columns < 1:
        raise ValueError("Last fret must be at or above the first fret.")
    pitches = tuning(p.tuning, p.rows)
    selected = set(p.positions.split())
    uncolored = set(p.uncolored.split())
    degrees = [pair[0] for pair in SPELLINGS]
    for token in p.spellings.split():
        for i, pair in enumerate(SPELLINGS):
            if token in pair:
                degrees[i] = token
                break
        else:
            raise ValueError(f"Unknown interval spelling: {token}")
    linked = set()
    for token in selected:
        if token.startswith("+"):
            row, fret = map(int, token[1:].split(":"))
            if 0 <= row < len(pitches):
                linked.add((pitches[row]+fret)%12)
    portrait = p.orientation == "vertical" or (p.orientation == "auto" and ctx.height > ctx.width)
    width, across = (ctx.height, ctx.width) if portrait else (ctx.width, ctx.height)
    margin = p.margin_mm / 25.4
    width -= 2*margin
    across -= 2*margin
    if min(width, across) <= 0:
        raise ValueError("Reduce the margin to less than half the shorter side of the paper or region.")
    dx, dy = width/columns, across/p.rows
    # Keep the string spacing stable while sliding the fret window.
    dot = min(.95/25.4, .062*min(dx,dy))
    height = across - 4*dot
    dy = height/p.rows
    radius = .37*min(dx, dy)
    # Use identical vertices for both circles so the inset stays uniform.
    rim = [(radius*math.cos(i*math.tau/40), radius*math.sin(i*math.tau/40)) for i in range(40)]
    rim.append(rim[0])
    ring = [[(.82*u, .82*v) for u,v in rim]]
    grid = []
    lettering = []
    templates = {}
    inks = [[] for _ in NOTES]
    if p.grid:
        grid.extend([[(i*dx, 0), (i*dx, height)] for i in range(columns+1)])
    if p.grid and p.fret_guides:
        if p.first_fret == 0:
            nut = dx - min(dx*.065, .75/25.4)
            grid.append([(nut, 0), (nut, height)])
        for col in range(columns):
            fret = p.first_fret+col
            if fret and fret%12 in (0, 3, 5, 7, 9):
                for offset in (-1.8, 1.8) if fret%12 == 0 else (0,):
                    grid.append(_inlay((col+.5)*dx + offset*dot, height+2*dot, dot))
    for row, pitch in enumerate(pitches):
        y = (p.rows-row-.5)*dy
        start = 0
        for col in range(columns):
            fret = p.first_fret + col
            note = (pitch+fret)%12
            if p.markers == "none" or (p.markers == "selected" and note not in linked
                                       and f"{row}:{fret}" not in selected):
                continue
            x = dx*(col+.5)
            if p.grid:
                grid.append([(start,y),(x-radius,y)])
                start = x+radius
            index = (note-NOTES.index(p.root))%12
            grid.append([(x+u,y+v) for u,v in rim])
            label = "" if p.labels == "blank" else (NOTES[note] if p.labels == "notes" else degrees[index])
            if label not in templates:
                strokes = text(label, 0, 0, radius*(.94 if len(label)==1 else .69 if len(label)==2 else .48),
                               anchor="middle", baseline="middle") if label else []
                if p.color_style == "ring":
                    # Wide accidentals need room inside the unbroken color stroke.
                    extent = max((math.hypot(u,v) for path in strokes for u,v in path), default=0)
                    if extent > .65*radius:
                        scale = .65*radius/extent
                        strokes = [[(scale*u, scale*v) for u,v in path] for path in strokes]
                    fill = ring if p.colors else []
                else:
                    fill = list(_hatch(radius, strokes, p.clearance_mm)) if p.colors else []
                templates[label] = strokes, fill
            strokes, fill = templates[label]
            if f"{row}:{fret}" in uncolored:
                fill = []
            # Rotate the playing surface, but keep glyphs and hatches upright.
            cx, cy = (across-y, x) if portrait else (x, y)
            for layer, paths in ((lettering, strokes), (inks[index], fill)):
                layer.extend([[(cx+u,cy+v) for u,v in line] for line in paths])
        if p.grid:
            grid.append([(start,y),(width,y)])
    if portrait:
        grid = [[(across-y,x) for x,y in line] for line in grid]
    grid.extend(lettering)
    if not grid and not any(inks):
        raise ValueError("No markers in this window. Show strings and frets or select visible markers.")
    drawing = Drawing()
    for color, lines in zip(["#000000"]+COLORS, [grid]+inks):
        if lines:
            if margin:
                drawing.extend([(x+margin, y+margin) for x,y in line] for line in lines)
            else:
                drawing.extend(lines)
            if p.colors:
                drawing.pen_runs.append([color, len(lines)])
    return drawing
