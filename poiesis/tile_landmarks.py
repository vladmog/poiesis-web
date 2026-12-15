"""Physical references for recovering a sheet after a plotter move."""
from bisect import bisect_left, bisect_right
from itertools import combinations
from math import dist

from .registration import PlotterPose
from .tile_ink import _at


def _confirmed_spans(paths, ledger):
    """Yield just the portions of the frozen polylines confirmed on paper."""
    for stroke, intervals in ledger.items():
        source = paths[int(stroke)]
        if intervals == [[0., 1.]]:
            yield source
            continue
        line, stations = [source[0]], [0.]
        for point in source[1:]:
            step = dist(line[-1], point)
            if step:
                line.append(point)
                stations.append(stations[-1] + step)
        if len(line) == 1:
            yield line
            continue
        along = [v / stations[-1] for v in stations]
        for a, b in intervals:
            interior = line[bisect_right(along, a):bisect_left(along, b)]
            yield [_at(line, along, a), *interior, _at(line, along, b)]


def _ink_features(span):
    """Pen ends and visible changes in direction, including closed paths."""
    line = [span[0]]
    for p in span[1:]:
        if dist(p, line[-1]) > 1e-9:
            line.append(p)
    if len(line) == 1:
        yield line[0], 2
        return
    if len(line) > 2 and dist(line[0], line[-1]) <= 1e-9:
        line = [line[-2], *line]
    else:
        yield line[0], 2
        yield line[-1], 2
    for a, b, c in zip(line, line[1:], line[2:]):
        ux, uy = b[0]-a[0], b[1]-a[1]
        vx, vy = c[0]-b[0], c[1]-b[1]
        cosine = (ux*vx + uy*vy) / (dist(a,b)*dist(b,c))
        if cosine < .75:  # a bend of at least 41 degrees
            yield b, 1


def _ink_candidates(paths, ledger, pose, travel, margin):
    # Retain a bounded sample from each part of the footprint. Dense photos can
    # contain hundreds of thousands of vertices.
    width, height = travel
    buckets = {}
    for span in _confirmed_spans(paths, ledger):
        for point, priority in _ink_features(span):
            x, y = pose.to_machine(point)
            if margin <= x <= width-margin and margin <= y <= height-margin:
                key = (int(x/width*9), int(y/height*7))
                chosen = buckets.setdefault(key, [])
                if all(dist(point,p) > .07 for _,p in chosen):
                    chosen.append((priority,point))
                    chosen.sort(key=lambda item: -item[0])
                    del chosen[3:]

    # A split in the source data can be invisible on paper. Check whether ink
    # continues straight past a candidate before offering it as a landmark.
    rays = {tuple(p):[] for chosen in buckets.values() for _,p in chosen}
    for span in _confirmed_spans(paths, ledger):
        for a, b in zip(span, span[1:]):
            du, dv = b[0]-a[0], b[1]-a[1]
            size = dist(a,b)
            if size < 1e-8:
                continue
            x,y = pose.to_machine(a)
            u,v = pose.to_machine(b)
            eps = .01
            x0,x1 = max(0,int((min(x,u)-eps)/width*9)), min(8,int((max(x,u)+eps)/width*9))
            y0,y1 = max(0,int((min(y,v)-eps)/height*7)), min(6,int((max(y,v)+eps)/height*7))
            for ix in range(x0,x1+1):
                for iy in range(y0,y1+1):
                    for _,p in buckets.get((ix,iy),()):
                        dx,dy = p[0]-a[0], p[1]-a[1]
                        along = (dx*du + dy*dv)/size
                        if not -eps <= along <= size+eps or abs(dx*dv-dy*du)/size > eps:
                            continue
                        directions = rays[tuple(p)]
                        for length, sign in ((along,-1), (size-along,1)):
                            direction = (sign*du/size, sign*dv/size)
                            if length > .001 and all(i*direction[0]+j*direction[1] < .97 for i,j in directions):
                                directions.append(direction)
    for p, directions in rays.items():
        if len(directions) == 2:
            (a,b),(c,d) = directions
            if a*c+b*d < -.85:
                continue
        yield p


def _known_marks(job):
    if job["phase"] != "survey":
        return set(job["marks"]) - set(job["released"])
    index = job["index"]
    known = {key for tile in job["tiles"][:index] for key in tile["draw"]}
    # Crosses have two strokes. A partially drawn arm has no surveyed center.
    done = job["mark_done"]
    for i, key in enumerate(job["tiles"][index]["draw"]):
        if all(done.get(str(2*i+n)) == [[0.,1.]] for n in (0,1)):
            known.add(key)
    return known


def candidates(job, paths):
    """Return up to ten named canvas-inch landmarks in this station's footprint.

    The first pair has a long baseline; the third provides an off-axis check.
    An empty result means available physical references cannot establish a
    sufficiently spread triangle. The user still has to identify the points.
    """
    tile = job["tiles"][job["index"]]
    last = job.get("pose")
    pose = PlotterPose(last["x"],last["y"],last["angle"]) if last else PlotterPose(*tile["origin"],tile.get("angle",0.))
    width,height = job["travel"]
    margin = job["margin"]
    known = _known_marks(job)
    fixed = [(key,p) for key,p in job["marks"].items() if key in known]
    fixed.extend(zip(("Paper TL","Paper TR","Paper BR","Paper BL"),job.get("sheet") or ()))
    pool = {}
    for key,point in fixed:
        x,y = pose.to_machine(point)
        if margin-1e-9 <= x <= width-margin+1e-9 and margin-1e-9 <= y <= height-margin+1e-9:
            pool.setdefault(tuple(point), key)
    fixed_points = list(pool)
    for point in _ink_candidates(paths,job.get("done",{}),pose,(width,height),margin):
        if all(dist(point,p) > .10 for p in fixed_points):
            pool.setdefault(point,None)
    if len(pool)<3:
        return {}
    a,b = max(combinations(pool,2), key=lambda pair:dist(*pair))
    baseline = dist(a,b)
    if baseline < min(2.,min(width,height)*.25):
        return {}
    def altitude(p):
        return abs((b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0]))/baseline
    c = max(pool,key=altitude)
    if altitude(c) < max(.12,min(width,height)*.025):
        return {}
    chosen = [a,b,c]
    while len(chosen)<10 and len(chosen)<len(pool):
        def score(p):
            nearest = min(dist(p,q) for q in chosen)
            return nearest * (1.6 if pool[p] else 1.)
        next_point = max(pool,key=score)
        if min(dist(next_point,p) for p in chosen) < .15:
            break
        chosen.append(next_point)
    result = {}
    ink_number = 0
    for p in chosen:
        name = pool[p]
        if name is None:
            ink_number += 1
            name = f"Ink {ink_number}"
        result[name] = list(p)
    return result
