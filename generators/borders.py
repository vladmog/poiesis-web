"""Plot a border just inside a paper or region, leaving the center open."""
import math

NAME = "Borders"
SPACE = "area-local"
DESCRIPTION = "Frame a paper or region. Thickness grows inward. Single line uses the physical nib width."
PARAMS = [
    {"key": "style", "type": "choice", "label": "Style", "default": "double",
     "choices": [["scroll", "Iron scrollwork"], ["heart", "Heart grille"], ["vine", "Acanthus vine"],
                 ["line", "Single line"], ["corners", "Corner Brackets"], ["double", "Double rule"], ["solid", "Solid band"],
                 ["deco", "Art Deco"], ["film", "Film perforations"],
                 ["ribbon", "Guilloché ribbon"], ["pearls", "String of pearls"]]},
    {"key": "corner_length", "type": "float", "label": "Arm length (mm)", "default": 2.29,
     "min": .25, "max": 50, "step": .01, "visible_when": {"style": "corners"}},
    {"key": "corner_inset", "type": "float", "label": "Corner inset (mm)", "default": 3.56,
     "min": 0, "max": 25, "step": .01, "visible_when": {"style": "corners"}},
    {"key": "thickness", "type": "float", "label": "Thickness (mm)", "default": 3.5,
     "min": .4, "max": 15, "step": .1,
     "hint": "Distance from outer to inner stroke. Allow at least 3 mm for ornaments."},
    {"key": "inset", "type": "float", "label": "Inset (mm)", "default": 0,
     "min": 0, "max": 25, "step": .1},
    {"key": "repeat", "type": "float", "label": "Repeat length (mm)", "default": 8,
     "min": 2, "max": 35, "step": .25, "hint": "Pitch for scrolls, hearts, vines, perforations, ribbon and pearls."},
    {"key": "spacing", "type": "float", "label": "Fill spacing (mm)", "default": .25,
     "min": .1, "max": 1, "step": .05, "visible_when": {"style": "solid"}},
]


IRON = ("scroll", "heart", "vine")


def _curve(start, *segments):
    """Linked cubic Beziers in one repeat, with the outer rail at y=0."""
    line = [start]
    for control1, control2, end in segments:
        points = (line[-1], control1, control2, end)
        for i in range(1, 13):
            u = i / 12
            v = 1 - u
            weights = (v**3, 3*v*v*u, 3*v*u*u, u**3)
            line.append(tuple(sum(a*b for a, b in zip(axis, weights)) for axis in zip(*points)))
    return line


def _ironwork(style):
    """Master patterns. Rotate or reflect half a scroll so the tips match."""
    if style == "heart":
        half = _curve((.50,.89),
                      ((.41,.74), (.09,.58), (.09,.32)),
                      ((.09,.04), (.43,.04), (.43,.32)),
                      ((.43,.53), (.21,.54), (.21,.35)),
                      ((.21,.26), (.30,.23), (.32,.33)))
        yield half[::-1] + [(1-u, v) for u, v in half[1:]]
        yield [(.5,.12), (.55,.30), (.5,.61), (.45,.30), (.5,.12)]
        return

    if style == "scroll":
        half = _curve((.275,.44),
                      ((.32,.54), (.21,.64), (.16,.53)),
                      ((.07,.33), (.29,.15), (.37,.39)),
                      ((.51,.78), (.065,1.10), (.045,.53)),
                      ((.03,.035), (.36,-.035), (.50,.50)))
        yield half + [(1-u, 1-v) for u, v in half[-2::-1]]
        leaf = _curve((.405,.15), ((.52,.12), (.60,.19), (.57,.40)),
                      ((.53,.27), (.45,.30), (.405,.15)))
    else:
        yield _curve((0,.5), ((.15,.10), (.35,.10), (.5,.5)),
                     ((.65,.90), (.85,.90), (1,.5)))
        curl = _curve((.25,.20), ((.04,.20), (.03,.84), (.235,.84)),
                      ((.42,.84), (.42,.41), (.25,.41)),
                      ((.145,.41), (.145,.69), (.255,.64)))
        yield curl
        yield [(1-u, 1-v) for u, v in curl]
        leaf = _curve((.43,.35), ((.44,.10), (.52,.12), (.59,.12)),
                      ((.55,.18), (.54,.38), (.43,.35)))
    yield leaf
    yield [(1-u, 1-v) for u, v in leaf]


def generate(p, ctx):
    # Work in mm so that a given recipe keeps its weight on different papers.
    if p.style == "corners":
        inset, arm = p.corner_inset / 25.4, p.corner_length / 25.4
        if min(ctx.width, ctx.height) <= 2*(inset+arm):
            raise ValueError("Reduce arm length or corner inset to keep the brackets separate.")
        # One continuous stroke per corner, always pointing into the page.
        return [[(x+sx*arm, y), (x, y), (x, y+sy*arm)]
                for x, sx in ((inset, 1), (ctx.width-inset, -1))
                for y, sy in ((inset, 1), (ctx.height-inset, -1))]
    x = p.inset
    w, h = ctx.width * 25.4 - 2*x, ctx.height * 25.4 - 2*x
    t = p.thickness
    if min(w, h) <= (0 if p.style == "line" else 2*t):
        raise ValueError("Reduce border thickness or inset to fit this region.")
    paths = []

    def closed(points):
        paths.append(points + points[:1])

    def rule(d):
        closed([(d, d), (w-d, d), (w-d, h-d), (d, h-d)])

    rule(0)
    if p.style == "solid":
        count = math.ceil(t / p.spacing)
        for i in range(1, count+1):
            rule(t*i/count)
    elif p.style != "line":
        rule(t)

    if p.style in IRON + ("ribbon", "pearls", "film", "deco"):
        motifs = list(_ironwork(p.style)) if p.style in IRON else []
        # Local coordinates along each edge. Reserve a square at each
        # corner, so the motifs never overlap or get sliced at a join.
        for length, point in [
            (w, lambda u, v: (u, v)), (h, lambda u, v: (w-v, u)),
            (w, lambda u, v: (w-u, h-v)), (h, lambda u, v: (v, h-u)),
        ]:
            span = length - 2*t
            count = min(400, max(1, round(span / max(p.repeat, t))))
            step = span/count
            c = t/2
            if motifs:
                # A quatrefoil at each miter. Fit full motifs to the rail.
                flower = []
                for k in range(64):
                    a = k * math.tau / 64
                    r = t * (.265 + .12*math.cos(4*a))
                    flower.append(point(c + r*math.cos(a), c + r*math.sin(a)))
                closed(flower)
                for i in range(count):
                    if p.style == "heart" and i:
                        u = t + step*i
                        closed([point(u, .23*t), point(u+.065*step, c),
                                point(u, .77*t), point(u-.065*step, c)])
                    for motif in motifs:
                        paths.append([point(t + step*(i+u), t*v) for u, v in motif])
                continue
            if p.style == "deco":
                # Interlocking stepped corners and a central lozenge.
                d = min(t, span/6)
                mid = length/2
                paths.append([point(u, v) for u, v in [
                    (c, c), (t+d, c), (t+d, .25*t), (mid-d, .25*t),
                    (mid, .75*t), (mid+d, .25*t), (length-t-d, .25*t),
                    (length-t-d, c), (length-c, c)]])
                paths.append([point(mid-d, .75*t), point(mid, .25*t), point(mid+d, .75*t)])
                continue

            if p.style != "film":
                closed([point(c, .18*t), point(.82*t, c), point(c, .82*t), point(.18*t, c)])
            if p.style == "ribbon":
                samples = count * 40
                for sign in (-1, 1):
                    paths.append([point(t + span*i/samples,
                                        c + sign*.33*t*math.sin(math.tau*i/40))
                                  for i in range(samples+1)])
            else:
                for i in range(count):
                    u = t + (i+.5)*step
                    if p.style == "film":
                        a, b = .29*step, .27*t
                        r = .25*min(a, b)
                        closed([point(u + sx*(a-r) + r*math.cos(k*math.pi/8),
                                      c + sy*(b-r) + r*math.sin(k*math.pi/8))
                                for j, (sx, sy) in enumerate([(1,1), (-1,1), (-1,-1), (1,-1)])
                                for k in range(j*4, j*4+5)])
                    else:
                        r = min(.32*t, .36*step)
                        closed([point(u+r*math.cos(k*math.tau/28), c+r*math.sin(k*math.tau/28))
                                for k in range(28)])
                        paths.append([point(u-step/2, c), point(u-r, c)])
                        paths.append([point(u+r, c), point(u+step/2, c)])
    return [[((x+u)/25.4, (x+v)/25.4) for u, v in line] for line in paths]
