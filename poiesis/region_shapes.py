"""A polygon mask has a stable vertex order inside a four-corner placement frame."""
from math import cos, sin, pi, dist

from .geometry import bbox, quad_mean_extent


def edges(points):
    return zip(points, points[1:] + points[:1])


def cross(a, b, p):
    return (b[0]-a[0])*(p[1]-a[1]) - (b[1]-a[1])*(p[0]-a[0])


def check_outline(points):
    if not 3 <= len(points) <= 32 or any(not 0 <= n <= 1 for p in points for n in p):
        raise ValueError("Use 3–32 clockwise vertices within the placement frame.")
    for i, (a, b) in enumerate(edges(points)):
        if any(cross(a, b, p) <= 1e-10 for j, p in enumerate(points)
               if j not in (i, (i+1) % len(points))):
            raise ValueError("The region outline must be strictly convex and clockwise.")
    return points


def regular_outline(n, frame):
    # Edge zero runs left to right, with the interior below it.
    angles = [-pi/2 + (2*i-1)*pi/n for i in range(n)]
    points = [(cos(a), sin(a)) for a in angles]
    l,t,r,b = bbox([points])
    w,h = quad_mean_extent(frame)
    scale = min(w/(r-l), h/(b-t))
    return [(.5+(x-(r+l)/2)*scale/w, .5+(y-(t+b)/2)*scale/h) for x,y in points]


def edge_frame(points, index):
    a, b = points[index], points[(index+1) % len(points)]
    length = dist(a,b)
    ux,uy = (b[0]-a[0])/length,(b[1]-a[1])/length
    local = [(x*ux+y*uy,-x*uy+y*ux) for x,y in points]
    l,t,r,b = bbox([local])
    frame = [(x*ux-y*uy,x*uy+y*ux) for x,y in [(l,t),(r,t),(r,b),(l,b)]]
    return frame, [((x-l)/(r-l),(y-t)/(b-t)) for x,y in local]


def interior_point(points,u,v):
    """Normalized row, then normalized distance across that row."""
    l,t,r,b = bbox([points])
    y=t+(b-t)*v
    xs=[]
    for a,z in edges(points):
        if abs(a[1]-y)<1e-10:
            xs.append(a[0])
        if (a[1]<y<z[1]) or (z[1]<y<a[1]):
            xs.append(a[0]+(y-a[1])*(z[0]-a[0])/(z[1]-a[1]))
    if not xs:
        raise ValueError("The vertical coordinate must lie inside the region.")
    return (min(xs)+u*(max(xs)-min(xs)),y)
