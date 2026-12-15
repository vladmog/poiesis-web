"""Single-pen screens for arbitrary grayscale Pillow images.

screen() stretches the tone image over a physical rectangle. Returned open
polylines use millimetres, origin at top left, and a clockwise screen angle.
All ink is the same width. Ripple modulates oscillation and track density,
hatch interlaces three line families, and grain lays seeded spiral burrs.
"""

from math import ceil, cos, floor, hypot, isfinite, pi, radians, sin, sqrt, tau
from random import Random


METHODS = ("ripple", "hatch", "grain")


def _rank(row):
    """Bit-reversed thresholds spread successive parallel tracks apart."""
    n = row % 32
    return (sum(((n >> i) & 1) << (4 - i) for i in range(5)) + 0.5) / 32


# Measured black-area fractions at nine equally spaced amounts of screen
# drive, with a 0.35 mm nib on a 1.25 mm pitch. Invert these transfer curves
# once in the tone lookup so that switching screens preserves perceived value.
_RESPONSE = {
    "ripple": (0, .112, .237, .275, .364, .539, .711, .845, .934),
    "grain": (0, .234, .468, .675, .829, .926, .972, .989, .996),
}


def _response(tone, method):
    if method == "hatch":
        return tone
    curve = _RESPONSE[method]
    target = tone * .93
    for i, (low, high) in enumerate(zip(curve, curve[1:])):
        if target <= high:
            return (i + (target-low)/(high-low)) / (len(curve)-1)
    return 1.0


class _Field:
    def __init__(self, image, width, height, gamma, method):
        self.image = image.convert("L")
        self.pixels = self.image.load()
        self.width, self.height = width, height
        self.sx, self.sy = self.image.width / width, self.image.height / height
        self.tones = [_response(((255 - g) / 255) ** gamma, method) for g in range(256)]

    def __call__(self, x, y):
        if not 0 <= x < self.width or not 0 <= y < self.height:
            return 0.0
        return self.tones[self.pixels[min(self.image.width - 1, int(x * self.sx)),
                                      min(self.image.height - 1, int(y * self.sy))]]


def _tracks(width, height, angle, spacing):
    """Scan lines intersected with the page, in alternating travel directions."""
    dx, dy = cos(angle), sin(angle)
    nx, ny = -dy, dx
    corners = ((0, 0), (width, 0), (width, height), (0, height))
    offsets = [nx*x + ny*y for x, y in corners]
    for row in range(floor(min(offsets) / spacing), ceil(max(offsets) / spacing)):
        offset = (row + 0.5) * spacing
        x, y = nx*offset, ny*offset
        low, high = -float("inf"), float("inf")
        for start, direction, limit in ((x, dx, width), (y, dy, height)):
            if abs(direction) < 1e-12:
                if not 0 <= start <= limit:
                    high = -float("inf")
                continue
            a, b = -start / direction, (limit - start) / direction
            low, high = max(low, min(a, b)), min(high, max(a, b))
        if high <= low:
            continue
        if row % 2:
            low, high = high, low
        direction = 1 if high > low else -1
        yield row, x + low * dx, y + low * dy, direction * dx, direction * dy, abs(high - low)


def _ripple(field, pen, pitch, angle, seed):
    # Below the coverage of one straight line per lane, progressively admit
    # lanes. Above it, progressively fold more ink into each full-width lane.
    base = min(1.0, pen / pitch)
    for row, x, y, dx, dy, length in _tracks(field.width, field.height, angle, pitch):
        threshold = _rank(row + seed) * base
        phase = (row * 0.381966 + seed * .031) * tau
        line = []
        flat_count = 0
        distance = 0.0
        while True:
            px, py = x + dx*distance, y + dy*distance
            tone = field(px, py)
            excess = max(0.0, (tone - base) / max(1e-9, 1 - base))
            amplitude = pitch * 0.52 * sqrt(excess)
            frequency = (0.33 + 2.0 * excess) / pitch
            if tone >= threshold:
                displacement = amplitude * sin(phase)
                point = px - dy * displacement, py + dx * displacement
                flat_count = flat_count + 1 if amplitude == 0 else 0
                if flat_count >= 3:
                    line[-1] = point
                else:
                    line.append(point)
            else:
                if len(line) >= 2:
                    yield line
                line = []
                flat_count = 0
            if distance >= length:
                break
            step = min(length-distance, pitch*.3, 1 / (8 * frequency))
            distance = min(length, distance+step)
            phase += tau * step * frequency
        if len(line) >= 2:
            yield line


def _hatch(field, pen, pitch, angle, seed):
    # Multiply white-area fractions across the three overlaid families. The
    # primary family carries the strongest grain; the obliques deepen shadows.
    spacing = max(pen * .90, pitch * .34)
    weights = ((0, .52), (67, .30), (-48, .18))
    for family, (turn, weight) in enumerate(weights):
        tracks = _tracks(field.width, field.height, angle + radians(turn), spacing)
        for row, x, y, dx, dy, length in tracks:
            threshold = _rank(row + 11*family + seed)
            # Invert the coverage curve once per line and sample a scalar mask.
            required = 1 - (1 - min(1.0, threshold*pen/spacing)) ** (1/weight)
            steps = max(1, ceil(length/(pitch*.34)))
            start = None
            for i in range(steps):
                u = (i + .5) * length / steps
                dark = field(x + dx * u, y + dy * u) * .97 >= required
                if dark and start is None:
                    start = i*length/steps
                if start is not None and (not dark or i+1 == steps):
                    end = (i + 1 if dark else i) * length / steps
                    yield [(x + dx * start, y + dy * start), (x + dx * end, y + dy * end)]
                    start = None


def _grain(field, pen, pitch, angle, seed):
    # Stratified, jittered centers prevent large random holes. The burr in
    # each cell grows in both diameter and turns as the local tone deepens.
    rng = Random(seed)
    cell = 2.10 * pitch
    rows = ceil(field.height / cell)
    cols = ceil(field.width / cell)
    for row in range(rows):
        for col in (range(cols) if row % 2 == 0 else reversed(range(cols))):
            x = (col + .5 + rng.uniform(-.24, .24)) * field.width / cols
            y = (row + .5 + rng.uniform(-.24, .24)) * field.height / rows
            turn = angle + rng.uniform(-pi/3, pi/3)
            start_phase = rng.uniform(0,tau)
            tone = field(x, y)
            if not tone:
                continue
            radius = .93*cell*sqrt(tone)
            turns = max(.13, radius / (pen * (1.35 - .55*tone)))
            count = max(3, ceil(turns * 11))
            ca, sa = cos(turn), sin(turn)
            line = []
            for i in range(count + 1):
                t = i/count
                a = start_phase + tau * turns * t
                u = radius*t*cos(a)
                v = radius*t*.69*sin(a)
                line.append((x + ca * u - sa * v, y + sa * u + ca * v))
            yield line


def _interval(a, b, width, height):
    lo, hi = 0.0, 1.0
    for pos, delta, limit in ((a[0], b[0]-a[0], width), (a[1], b[1]-a[1], height)):
        if delta == 0:
            if not 0 <= pos <= limit:
                return None
        else:
            t0, t1 = -pos/delta, (limit-pos)/delta
            lo, hi = max(lo, min(t0, t1)), min(hi, max(t0, t1))
    return (lo, hi) if hi > lo else None


def _visible_spans(a, b, interval, mask, pixels, sx, sy):
    """Partition a clipped segment at pixel crossings, then merge adjoining ink."""
    if mask is None:
        return [interval]
    lo, hi = interval
    dx, dy = b[0] - a[0], b[1] - a[1]
    cuts = [lo, hi]
    for start, delta, scale in ((a[0], dx, sx), (a[1], dy, sy)):
        if delta:
            v0 = (start + delta * lo) * scale
            v1 = (start + delta * hi) * scale
            edges = range(floor(min(v0, v1)) + 1, ceil(max(v0, v1)))
            cuts.extend((edge / scale - start) / delta for edge in edges)
    cuts.sort()
    spans = []
    for left, right in zip(cuts, cuts[1:]):
        if right - left <= 1e-12:
            continue
        mid = (left + right) * .5
        px = min(mask.width - 1, max(0, int((a[0] + dx * mid) * sx)))
        py = min(mask.height - 1, max(0, int((a[1] + dy * mid) * sy)))
        if pixels[px, py]:
            if spans and abs(spans[-1][1] - left) < 1e-10:
                spans[-1] = spans[-1][0], right
            else:
                spans.append((left, right))
    return spans


def _clip(lines, width, height, mask):
    """Split strokes exactly at frame and mask boundaries, even one-pixel slits."""
    pixels = mask.load() if mask is not None else None
    sx, sy = (mask.width / width, mask.height / height) if mask is not None else (0, 0)
    for path in lines:
        current = []
        for a, b in zip(path, path[1:]):
            interval = _interval(a, b, width, height)
            spans = _visible_spans(a, b, interval, mask, pixels, sx, sy) if interval else []
            if not spans:
                if len(current) >= 2:
                    yield current
                current = []
                continue
            dx, dy = b[0] - a[0], b[1] - a[1]
            for left, right in spans:
                def at(t):
                    return (min(width, max(0, a[0] + dx * t)),
                            min(height, max(0, a[1] + dy * t)))
                p, q = at(left), at(right)
                if current and hypot(p[0] - current[-1][0], p[1] - current[-1][1]) > 1e-8:
                    if len(current) >= 2:
                        yield current
                    current = []
                if not current:
                    current.append(p)
                if p != q:
                    current.append(q)
        if len(current) >= 2:
            yield current


def screen(image, width_mm, height_mm, *, method, pen_mm=.35, pitch_mm=1.25,
           angle_deg=0, gamma=1.0, seed=7, mask=None):
    """Convert Pillow luminance to pen strokes in local millimetres.

    White gives bare paper. Gamma applies to darkness; values below one deepen
    midtones. Pitch sets the texture scale. A good starting pitch is 3–5 nib
    widths. An optional same-size L mask cuts centerlines at pixel boundaries;
    ink extends one nib radius either side of a plotted centerline.
    """
    if method not in METHODS:
        raise ValueError("Choose ripple, hatch, or grain")
    if not all(isfinite(v) and v > 0 for v in (width_mm, height_mm, pen_mm, pitch_mm, gamma)):
        raise ValueError("Frame, pen, pitch and gamma must be positive and finite")
    if not isfinite(angle_deg):
        raise ValueError("Use a finite screen angle")
    if mask is not None:
        if mask.size != image.size:
            raise ValueError("The mask must match the source image dimensions")
        mask = mask.convert("L")
        if mask.getbbox() is None:
            return []
    field = _Field(image, width_mm, height_mm, gamma, method)
    algorithm = {"ripple": _ripple, "hatch": _hatch, "grain": _grain}[method]
    lines = algorithm(field, pen_mm, pitch_mm, radians(angle_deg), seed)
    return list(_clip(lines, width_mm, height_mm, mask))


# Edges in clockwise order: top, right, bottom, left. At a diagonal ambiguity,
# keep diagonally touching foreground pixels separate (4-connected foreground).
_MARCH = (
    (), ((3, 0),), ((0, 1),), ((3, 1),),
    ((1, 2),), ((3, 0), (1, 2)), ((0, 2),), ((3, 2),),
    ((2, 3),), ((0, 2),), ((0, 1), (2, 3)), ((1, 2),),
    ((3, 1),), ((0, 1),), ((3, 0),), (),
)


def _reduce_contour(path, tolerance):
    """Iterative Douglas–Peucker in physical units, preserving small loops."""
    if not tolerance or len(path) <= 2:
        return path
    keep = {0, len(path) - 1}
    pending = [(0, len(path) - 1)]
    while pending:
        first, last = pending.pop()
        x, y = path[first]
        dx, dy = path[last][0] - x, path[last][1] - y
        length2 = dx * dx + dy * dy
        longest = tolerance * tolerance
        split = None
        for index in range(first + 1, last):
            u, v = path[index][0] - x, path[index][1] - y
            t = max(0., min(1., (u*dx + v*dy) / length2)) if length2 else 0.
            distance2 = (u-t*dx)**2 + (v-t*dy)**2
            if distance2 > longest:
                longest, split = distance2, index
        if split is not None:
            keep.add(split)
            pending.extend(((first, split), (split, last)))
    if path[0] == path[-1] and len(keep) < 4:
        return path
    return [path[i] for i in sorted(keep)]


def mask_outlines(mask, width_mm, height_mm, tolerance_mm=.08):
    """Trace a binary mask's internal edges as open strokes or closed loops.

    Nonzero pixels are foreground. A half-pixel isocontour cuts between
    foreground and background; a contour reaching the page stops at its edge.
    Solid foreground or background produces no strokes. Reduction tolerance
    is measured in millimetres; pass zero to keep every marching-square vertex.
    """
    if not all(isfinite(v) and v > 0 for v in (width_mm, height_mm)):
        raise ValueError("Frame width and height must be positive and finite")
    if not isfinite(tolerance_mm) or tolerance_mm < 0:
        raise ValueError("Use a nonnegative finite outline tolerance")
    bitmap = mask.convert("L").point([0] + [1]*255)
    w, h = bitmap.size
    if w == 0 or h == 0 or bitmap.getextrema() in ((0, 0), (1, 1)):
        return []
    data = bitmap.tobytes()
    # Extend the first and last pixel centers to the physical frame. This
    # gives true edge endpoints without introducing a rectangular outline.
    rows = []
    for r in range(h):
        source = data[r*w:(r+1)*w]
        rows.append(source[:1] + source + source[-1:])
    rows = [rows[0], *rows, rows[-1]]
    neighbors = {}
    for r, (top, bottom) in enumerate(zip(rows, rows[1:])):
        for c in range(w + 1):
            code = top[c] + 2*top[c+1] + 4*bottom[c+1] + 8*bottom[c]
            if code == 0 or code == 15:
                continue
            x, y = 2*c, 2*r
            edges = ((x+1, y), (x+2, y+1), (x+1, y+2), (x, y+1))
            for ia, ib in _MARCH[code]:
                a, b = edges[ia], edges[ib]
                neighbors.setdefault(a, []).append(b)
                neighbors.setdefault(b, []).append(a)

    def physical(vertex):
        u, v = vertex
        x = min(w, max(0., (u - 1) * .5))
        y = min(h, max(0., (v - 1) * .5))
        return (width_mm*x/w, height_mm*y/h)

    paths = []
    # Start open paths at the frame before walking any remaining closed loops.
    endpoints = [key for key, links in neighbors.items() if len(links) == 1]
    for start in endpoints + list(neighbors):
        if not neighbors[start]:
            continue
        path = [physical(start)]
        here = start
        while neighbors[here]:
            nxt = neighbors[here].pop()
            neighbors[nxt].remove(here)
            path.append(physical(nxt))
            here = nxt
        reduced = _reduce_contour(path, tolerance_mm)
        if len(reduced) == 2:
            (x0, y0), (x1, y1) = reduced
            # A tiny recess touching the border can reduce to a line *on* it.
            if (x0 == x1 and x0 in (0, width_mm)) or (y0 == y1 and y0 in (0, height_mm)):
                reduced = path
        paths.append(reduced)
    return paths
