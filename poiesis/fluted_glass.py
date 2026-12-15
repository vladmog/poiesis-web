"""Orthographic cylindrical glass. Coordinates in the optical model are millimeters."""
from bisect import bisect_left, bisect_right
from math import asin, ceil, floor, hypot, sin, sqrt, tan

from .geometry import EffectPointLimit, clip_to_quad, invert_quad, map_quad_uv, quad_mean_extent, sample_curve


def source_offset(x, pitch, gap, index):
    """Trace the camera ray at local x through a circular cap and planar back."""
    radius = .65 * pitch
    height = 1.5 + sqrt(radius**2 - x*x) - sqrt(radius**2 - (pitch/2)**2)
    normal = asin(x / radius)
    inside = asin(sin(normal) / index) - normal
    outside = asin(index * sin(inside))
    return x + height*tan(inside) + gap*tan(outside)


def inverse_branches(pitch, gap, index):
    # A source point can have several images. Split at each turning point
    # before inverting, retaining both sides of a fold and each separate lens.
    xs = [pitch*(i/96 - .5) for i in range(97)]
    source = [source_offset(x, pitch, gap, index) for x in xs]
    turns = [i for i in range(1,96) if (source[i]-source[i-1])*(source[i+1]-source[i]) <= 0]
    bounds = [0, *turns, 96]
    for a,b in zip(bounds,bounds[1:]):
        s, x = source[a:b+1], xs[a:b+1]
        if s[0] > s[-1]:
            s.reverse()
            x.reverse()
        if s[-1] - s[0] > 1e-12:
            yield s,x


def bend_samples(samples, positions, tolerance_mm):
    """Interior lookup knots needed to draw an inverse branch at pen precision.

    Bound the error along the lens axis at each original knot. The lookup is
    piecewise linear, so this also bounds its error between knots. Keep the
    dense lookup itself for accurate segment endpoints and caustic locations.
    """
    keep = []
    pending = [(0, len(samples)-1)]
    while pending:
        a,b = pending.pop()
        if b-a < 2:
            continue
        slope = (positions[b]-positions[a])/(samples[b]-samples[a])
        def error(i):
            chord = positions[a] + (samples[i]-samples[a])*slope
            return abs(positions[i]-chord)
        worst = max(range(a+1,b),key=error)
        if error(worst)>tolerance_mm:
            keep.append(samples[worst])
            pending.extend(((a,worst),(worst,b)))
    return sorted(keep)


def _inverse(s, samples, positions):
    i = min(len(samples)-2, max(0,bisect_right(samples,s)-1))
    weight = (s-samples[i])/(samples[i+1]-samples[i])
    return positions[i] + weight*(positions[i+1]-positions[i])


def axis_pitches(effect, width, height):
    if "pitch_mm" in effect:
        return effect["pitch_mm"], None
    x, y = effect["subdivisions_x"], effect["subdivisions_y"]
    return (width/x if x>1 else None, height/y if y>1 else None)


def distort(lines, quad, effect, limit):
    if effect["ior"] == 1:
        return lines
    width, height = quad_mean_extent(quad)
    px, py = axis_pitches(effect, 25.4*width, 25.4*height)
    if px:
        lines = _distort_axis(lines, quad, px, effect, limit)
    if py:
        tl,tr,br,bl = quad
        lines = _distort_axis(lines, (tl,bl,br,tr), py, effect, limit)
    return lines


def _distort_axis(lines, quad, pitch, effect, limit):
    gap, index = effect["gap_mm"], effect["ior"]
    width = quad_mean_extent(quad)[0] * 25.4
    if width < 1e-8:
        return []
    # Use 0.01 mm per axis, measured along the widest edge of the paper.
    tl,tr,br,bl = quad
    max_edge = max(hypot(tr[0]-tl[0],tr[1]-tl[1]), hypot(br[0]-bl[0],br[1]-bl[1]))
    tolerance = .01*width/(25.4*max_edge)
    branches = [(s,x,bend_samples(s,x,tolerance)) for s,x in inverse_branches(pitch,gap,index)]
    lens_count = ceil(width/pitch)
    twist = (tl[0]-tr[0]+br[0]-bl[0], tl[1]-tr[1]+br[1]-bl[1])
    keystoned = max(map(abs,twist)) > 1e-9
    out, count = [], 0
    for line in clip_to_quad(lines,quad):
        previous = {}
        uv = [invert_quad(quad,p) for p in line]
        for segment_index,(start,end) in enumerate(zip(uv,uv[1:])):
            active = {}
            if start is None or end is None:
                previous = {}
                continue
            x0,x1 = start[0]*width,end[0]*width
            dx = x1-x0
            if keystoned:
                # At constant source U the frame is a straight ruling. Intersect
                # it with the physical stroke to recover V on keystoned sheets.
                ax,ay = line[segment_index]
                bx,by = line[segment_index+1]
                def cross_ray(x,y):
                    return x*(by-ay)-y*(bx-ax)
                top_offset = cross_ray(ax-tl[0],ay-tl[1])
                across = cross_ray(tr[0]-tl[0],tr[1]-tl[1])
                down = cross_ray(bl[0]-tl[0],bl[1]-tl[1])
                skew = cross_ray(*twist)
            def height(source_x):
                if keystoned:
                    u = source_x/width
                    divisor = down+u*skew
                    if abs(divisor)>1e-14:
                        return (top_offset-u*across)/divisor
                return start[1]+(source_x-x0)/dx*(end[1]-start[1])
            for branch,(samples,positions,bends) in enumerate(branches):
                first = max(0,ceil((min(x0,x1)-samples[-1])/pitch-.5-1e-10))
                last = min(lens_count-1,floor((max(x0,x1)-samples[0])/pitch-.5+1e-10))
                for lens in range(first,last+1):
                    center = (lens+.5)*pitch
                    a,b = x0-center,x1-center
                    lo,hi = max(min(a,b),samples[0]), min(max(a,b),samples[-1])
                    if hi < lo or (hi == lo and abs(dx)>1e-10):
                        continue
                    if abs(dx) <= 1e-10:
                        u = (center+_inverse(lo,samples,positions))/width
                        segment = [map_quad_uv(quad,u,v) for v in (start[1],end[1])]
                    else:
                        def project(s):
                            return map_quad_uv(quad,(center+_inverse(s,samples,positions))/width,
                                               height(center+s))
                        inner = bends[bisect_right(bends,lo):bisect_left(bends,hi)]
                        ss = [lo,*(inner if start[1]!=end[1] else ()),hi]
                        if dx < 0:
                            ss.reverse()
                        if keystoned and start[1]!=end[1]:
                            # A bilinear frame adds curvature even on an almost
                            # linear portion of a flute. Measure it in pen space.
                            segment = [project(ss[0])]
                            for a0,b0 in zip(ss,ss[1:]):
                                arc = sample_curve(lambda t: project(a0+(b0-a0)*t), .01/25.4)
                                segment.extend(arc[1:])
                        else:
                            segment = [project(s) for s in ss]
                    key = lens,branch
                    run = previous.get(key)
                    if run and all(abs(p-q)<1e-9 for p,q in zip(run[-1],segment[0])):
                        run.extend(segment[1:])
                        count += len(segment)-1
                    else:
                        run = segment
                        out.append(run)
                        count += len(segment)
                    active[key] = run
                    if count > limit:
                        raise EffectPointLimit("Fluted glass produced too many points. Reduce subdivisions or the glass gap.")
            previous = active
    return clip_to_quad(out,quad)
