"""Persistent pen-down coverage on an immutable set of drawing strokes.

Ledger intervals are fractions of the original stroke's physical arc length.
Different strokes can cross or even coincide without consuming each other's ink.
The endpoints of adjacent intervals intentionally meet. Zero-length, pen-down
dots are atomic strokes with domain [0, 1].
"""
from bisect import bisect_left, bisect_right
from itertools import combinations
from math import dist, isfinite, sqrt

from .geometry import _clip_segment
from .registration import PlotterPose


# Only close roundoff gaps between two calculations of the same endpoint.
_EPS = 2e-14


def _union(intervals):
    merged = []
    for start, end in sorted(intervals, key=lambda pair: pair[0]):
        if not (0 <= start <= end <= 1):
            raise ValueError("Stroke progress must be a finite interval between 0 and 1.")
        if end <= start:
            continue
        start = 0. if start < _EPS else start
        end = 1. if 1.-end < _EPS else end
        if merged and start <= merged[-1][1] + _EPS:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return merged


def _subtract(intervals, exclusions):
    """Subtract two sorted, disjoint interval sets with a forward cursor."""
    result = []
    j = 0
    for left, right in intervals:
        while j < len(exclusions) and exclusions[j][1] <= left:
            j += 1
        k = j
        while k < len(exclusions):
            a, b = exclusions[k]
            if a >= right:
                break
            if a > left + _EPS:
                result.append((left, a))
            left = max(left, b)
            if left >= right:
                break
            k += 1
        if right > left + _EPS:
            result.append((left, right))
    return result


def commit(done, runs):
    """Record confirmed stroke intervals; repeated acknowledgements are harmless."""
    updated = dict(done)
    touched = {}
    for run in runs:
        key = str(run["stroke"])
        touched.setdefault(key, []).append((run["start"], run["end"]))
    for key, additions in touched.items():
        updated[key] = _union([*done.get(key, ()), *additions])
    return updated


def remaining(paths, done):
    """Count original pen-down strokes that still have any pending ink."""
    return sum(len(path) >= 2 and done.get(str(i)) != [[0, 1]]
               for i, path in enumerate(paths))


def _disc(p, q, cx, cy, radius):
    """Parameter interval of a nonzero segment inside a registration keepout."""
    if (max(p[0], q[0]) < cx-radius or min(p[0], q[0]) > cx+radius or
            max(p[1], q[1]) < cy-radius or min(p[1], q[1]) > cy+radius):
        return None
    dx, dy = q[0]-p[0], q[1]-p[1]
    px, py = cx-p[0], cy-p[1]
    length2 = dx*dx + dy*dy
    if not length2:
        return (0., 1.) if px*px + py*py < radius*radius else None
    perpendicular2 = (px*dy - py*dx)**2 / length2
    if perpendicular2 >= radius*radius:
        return None
    middle = (px*dx + py*dy) / length2
    half = sqrt((radius*radius - perpendicular2) / length2)
    lo, hi = max(0., middle-half), min(1., middle+half)
    return (lo, hi) if hi > lo else None


def _at(path, stations, s):
    if s <= 0:
        return path[0]
    if s >= 1:
        return path[-1]
    i = bisect_right(stations, s) - 1
    fraction = (s - stations[i]) / (stations[i + 1] - stations[i])
    a, b = path[i:i + 2]
    return (a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction)


def _pose(value):
    if isinstance(value, dict):
        return PlotterPose(value["x"], value["y"], value.get("angle", 0.))
    return value


def _bounds(points):
    return (min(x for x, y in points), min(y for x, y in points),
            max(x for x, y in points), max(y for x, y in points))


def _future_footprints(poses, travel, margin):
    width, height = travel
    if margin < 0 or 2*margin >= min(travel):
        raise ValueError("Placement clearance must leave a usable drawing area.")
    return [(pose.to_canvas((margin, margin)), pose.matrix(),
             width - 2 * margin, height - 2 * margin) for pose in map(_pose, poses)]


def _fits_later(points, footprints):
    # For convex travel, checking every vertex also checks every edge.
    for (x, y), (c, s), w, h in footprints:
        if all(-_EPS <= c * (px - x) + s * (py - y) <= w + _EPS and
               -_EPS <= -s * (px - x) + c * (py - y) <= h + _EPS for px, py in points):
            return True
    return False


def allocate(paths, done, pose, travel, keepouts=(), whole_stroke_poses=(), margin=0.):
    """Return drawable runs; preserve intact strokes that fit a later inset footprint."""
    return _allocate(paths, done, pose, travel, keepouts, whole_stroke_poses, margin)


def _allocate(paths, done, pose, travel, keepouts=(), whole_stroke_poses=(), margin=0.,
              source_boxes=None, intervals_only=False):
    """Plan all pending ink reachable at an actual measured position.

    Pose maps machine inches into the frozen document's canvas inches.
    Keepouts are (canvas x, canvas y, radius in inches). Each returned run
    has machine coordinates ready for the device, and a stable ledger key.
    Calling this function alone never marks anything complete.
    """
    pose = _pose(pose)
    width, height = travel
    if not all(isfinite(v) and v > 0 for v in travel):
        raise ValueError("Plotter travel must be finite and positive.")
    # Clip in machine space, preserving the parameters on the original stroke.
    planes = [(1, 0, 0), (-1, 0, width), (0, 1, 0), (0, -1, height)]
    discs = []
    for x, y, radius in keepouts:
        cx, cy = pose.to_machine((x, y))
        # Distance to the closest point on this placement's travel rectangle.
        dx, dy = max(-cx, cx - width, 0.), max(-cy, cy - height, 0.)
        if dx * dx + dy * dy <= radius * radius:
            discs.append((cx, cy, radius))
    result = []
    later = _future_footprints(whole_stroke_poses, travel, margin) if whole_stroke_poses else []
    view = _bounds([pose.to_canvas(p) for p in ((0, 0), (width, 0), (width, height), (0, height))])
    c, s = pose.matrix()
    for stroke, path in enumerate(paths):
        ledger = done.get(str(stroke), ())
        if ledger == [[0, 1]] or len(path) < 2:
            continue
        if source_boxes:
            left, top, right, bottom = source_boxes[stroke]
            if (right < view[0] - _EPS or left > view[2] + _EPS or
                    bottom < view[1] - _EPS or top > view[3] + _EPS):
                continue
            if intervals_only and not discs and pose.angle == 0 and (
                    left >= view[0] and right <= view[2] and top >= view[1] and bottom <= view[3]):
                result.extend({"stroke": stroke, "start": a, "end": b}
                              for a, b in _subtract([(0., 1.)], ledger))
                continue
        line, stations = [], []
        previous = None
        for x, y in path:
            # Measure in the immutable source; every machine pose must address
            # exactly the same arc-length coordinates, even after rotation.
            station = stations[-1] + dist((x, y), previous) if stations else 0.
            if stations and station == stations[-1]:
                continue
            u, v = x - pose.x, y - pose.y
            mx, my = c * u + s * v, -s * u + c * v
            # Rigid rotation can round a point lying on an edge a few ulps outside.
            if abs(mx) <= _EPS:
                mx = 0.
            elif abs(mx - width) <= _EPS:
                mx = width
            if abs(my) <= _EPS:
                my = 0.
            elif abs(my - height) <= _EPS:
                my = height
            line.append((mx, my))
            stations.append(station)
            previous = (x, y)
        if len(line) == 1:
            x, y = line[0]
            if (not ledger and 0 <= x <= width and 0 <= y <= height
                    and all(dist((x, y), (cx, cy)) > r for cx, cy, r in discs)):
                result.append({"stroke": stroke, "start": 0., "end": 1., "path": [line[0], line[0]]})
            continue
        if (max(x for x, y in line) < 0 or min(x for x, y in line) > width or
                max(y for x, y in line) < 0 or min(y for x, y in line) > height):
            continue
        total = stations[-1]
        stations = [value/total for value in stations]
        eligible = []
        for i, (a, b) in enumerate(zip(line, line[1:])):
            clipped = _clip_segment(a, b, planes, tol=0.)
            if not clipped:
                continue
            lo, hi = clipped[2:]
            if hi <= lo:
                continue
            cuts = [hole for cx, cy, radius in discs if (hole := _disc(a, b, cx, cy, radius))]
            pieces = _subtract([(lo, hi)], _union(cuts)) if cuts else [(lo, hi)]
            s0, s1 = stations[i:i+2]
            for first, last in pieces:
                left = s0 if first == 0 else s0+(s1-s0)*first
                right = s1 if last == 1 else s0+(s1-s0)*last
                if eligible and left <= eligible[-1][1] + _EPS:
                    eligible[-1][1] = right
                else:
                    eligible.append([left, right])
        available = _subtract(eligible, ledger)
        if later and available:
            # A short lead-in at the margin should not split an otherwise whole
            # unprinted interval. Use the later pose's guaranteed interior.
            pending = _subtract([(0., 1.)], ledger)
            defer = []
            available_index = 0
            for a, b in pending:
                while available_index < len(available) and available[available_index][1] <= a:
                    available_index += 1
                if available_index == len(available):
                    break
                lo, hi = available[available_index]
                if lo >= b or (lo <= a + _EPS and hi >= b - _EPS):
                    continue
                interior = line[bisect_right(stations, a):bisect_left(stations, b)]
                vertices = [_at(line, stations, a), *interior, _at(line, stations, b)]
                if _fits_later([pose.to_canvas(p) for p in vertices], later):
                    defer.append((a, b))
            available = _subtract(available, defer)
        for first, last in available:
            if intervals_only:
                result.append({"stroke": stroke, "start": first, "end": last})
                continue
            middle = line[bisect_right(stations, first):bisect_left(stations, last)]
            pts = [_at(line, stations, first), *middle, _at(line, stations, last)]
            # Numerical interpolation on an edge can be outside by one ulp.
            pts = [(max(0., min(width, x)), max(0., min(height, y))) for x, y in pts]
            result.append({"stroke": stroke, "start": first, "end": last, "path": pts})
    return result


def uncovered(paths, done, poses, travel):
    """Intervals unreachable by *any* of the supplied remaining positions."""
    covered = done
    boxes = [_bounds(path) if len(path) >= 2 else None for path in paths]
    for pose in poses:
        runs = _allocate(paths, covered, pose, travel, source_boxes=boxes, intervals_only=True)
        covered = commit(covered, runs)
    return [{"stroke": i, "start": a, "end": b}
            for i, path in enumerate(paths) if len(path) >= 2
            for a, b in _subtract([(0., 1.)], covered.get(str(i), ()))]


def drawing_route(paths, poses, travel, margin=0.):
    """A cover of the actual frozen strokes, retaining original stop indices.

    Try inset footprints first. Solve small ambiguous covers exactly; for
    larger ones use weighted set cover followed by redundant-stop removal.
    Among equivalent stop counts prefer positions containing whole strokes.
    """
    poses = [_pose(value) for value in poses]
    _future_footprints(poses, travel, margin)  # validate clearance
    boxes = [_bounds(path) if len(path)>=2 else None for path in paths]
    lengths = [sum(dist(a,b) for a,b in zip(path,path[1:])) for path in paths]
    for clearance in dict.fromkeys((margin,0.)):
        strokes = [[] for _ in paths]
        whole = [0.] * len(poses)
        footprint = [side-2*clearance for side in travel]
        for i,pose in enumerate(poses):
            origin = pose.to_canvas((clearance,clearance))
            inset = PlotterPose(*origin,pose.angle)
            for run in _allocate(paths,{},inset,footprint,source_boxes=boxes,intervals_only=True):
                s,a,b = run["stroke"],run["start"],run["end"]
                strokes[s].append((a,b,i))
                if a <= _EPS and b >= 1-_EPS:
                    whole[i] += max(lengths[s], .001)
        # Every atom of a stroke has a constant set of potential owners.
        # Aggregate atoms with identical choices; no raster approximations.
        weights = {}
        for s,runs in enumerate(strokes):
            if boxes[s] is None:
                continue
            events = [(a,1,i) for a,b,i in runs] + [(b,-1,i) for a,b,i in runs]
            # Single forward sweep handles a scribble reentering tiles many times.
            active = set()
            start = 0.
            for end,change,i in sorted(events) + [(1.,0,-1)]:
                if end-start > _EPS:
                    choices = frozenset(active)
                    weights[choices] = weights.get(choices,0.) + (end-start)*max(lengths[s],.001)
                if change > 0:
                    active.add(i)
                elif change < 0:
                    active.discard(i)
                start = end
        if frozenset() not in weights:
            break
    else:
        raise ValueError("Planned positions leave part of the drawing out of reach.")

    required = {next(iter(c)) for c in weights if len(c)==1}
    optional = {c for c in weights if c.isdisjoint(required)}
    if not optional:
        return sorted(required)
    candidates = sorted(set.union(set(), *optional), key=lambda i:(-whole[i],i))
    if len(candidates) <= 14:
        for count in range(1,len(candidates)+1):
            covers = (combo for combo in combinations(candidates,count)
                      if all(not c.isdisjoint(combo) for c in optional))
            best = max(covers,key=lambda combo:sum(whole[i] for i in combo),default=None)
            if best:
                return sorted(required.union(best))

    # A wide, dense poster generally makes most of its tiles mandatory.
    # The heuristic only visits positions for which there is a real choice.
    chosen = set(required)
    left = optional
    while left:
        i = max(candidates,key=lambda idx:sum(weights[c] for c in left if idx in c))
        chosen.add(i)
        left = {c for c in left if i not in c}
    for i in reversed(candidates):
        trial = chosen-{i}
        if all(not c.isdisjoint(trial) for c in optional):
            chosen = trial
    return sorted(chosen)
