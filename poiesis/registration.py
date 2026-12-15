"""Rigid registration between project inches and the plotter's native inches."""
from dataclasses import dataclass
from math import atan2, cos, degrees, hypot, radians, sin


@dataclass(frozen=True)
class PlotterPose:
    x: float = 0.
    y: float = 0.
    angle: float = 0.

    def matrix(self):
        a = radians(self.angle)
        return cos(a), sin(a)

    def to_canvas(self, point):
        c, s = self.matrix()
        x, y = point
        return self.x + c*x - s*y, self.y + s*x + c*y

    def to_machine(self, point):
        c, s = self.matrix()
        x, y = point[0]-self.x, point[1]-self.y
        return c*x + s*y, -s*x + c*y

    def machine_paths(self, paths):
        if self == PlotterPose():
            return paths
        c, s = self.matrix()
        return [[(c*(x-self.x)+s*(y-self.y), -s*(x-self.x)+c*(y-self.y))
                 for x, y in line] for line in paths]


def register_edge(quad, edge, corner, along, travel):
    i = edge if isinstance(edge,int) else ('top', 'right', 'bottom', 'left').index(edge)
    if not 0 <= i < len(quad):
        raise ValueError('Choose an edge on this region.')
    start, end = quad[i], quad[(i+1) % len(quad)]
    dx, dy = end[0]-start[0], end[1]-start[1]
    angle = atan2(dy, dx)
    if (corner is None) != (along is None):
        raise ValueError("Capture both the corner and a point on the selected edge.")
    if corner is not None:
        def within_travel(point):
            for value, limit in zip(point, travel):
                if not -1e-7 <= value <= limit + 1e-7:
                    raise ValueError("Captured points must lie within plotter travel.")
            return tuple(max(0, min(value, limit)) for value, limit in zip(point, travel))

        corner, along = within_travel(corner), within_travel(along)
        u, v = along[0]-corner[0], along[1]-corner[1]
        length = hypot(u,v)
        if length < .05 or length > hypot(dx,dy)+.02 or u <= abs(v):
            raise ValueError("Jog farther along the selected edge toward its named endpoint, with the plotter roughly parallel to that edge.")
        angle -= atan2(v,u)
    else:
        corner = (0,0)
    pose = PlotterPose(angle=degrees(angle))
    x, y = pose.to_canvas(corner)
    return PlotterPose(start[0]-x, start[1]-y, pose.angle)
