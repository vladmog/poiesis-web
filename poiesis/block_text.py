"""Hatch installed Helvetica glyph outlines in a common text coordinate system."""
from functools import lru_cache
import math
import os
from pathlib import Path
from types import SimpleNamespace

from fontTools.ttLib import TTFont
from fontTools.pens.basePen import BasePen
from shapely import affinity
from shapely.geometry import LineString, Polygon
from shapely.ops import unary_union


class OutlinePen(BasePen):
    def __init__(self, glyphs):
        super().__init__(glyphs)
        self.contours = []
        self.points = []

    def _moveTo(self, pt):
        self.points = [pt]

    def _lineTo(self, pt):
        self.points.append(pt)

    def _curve(self, controls):
        # Subdivide until the control polygon is flat at font-unit precision.
        start, end = controls[0], controls[-1]
        dx, dy = end[0] - start[0], end[1] - start[1]
        span = math.hypot(dx, dy)
        length = sum(math.dist(a, b) for a, b in zip(controls, controls[1:]))
        if length - span <= 1 and all(abs(dx*(p[1]-start[1])-dy*(p[0]-start[0])) <= max(1, span) for p in controls[1:-1]):
            self.points.append(end)
            return
        levels = [controls]
        while len(levels[-1]) > 1:
            row = levels[-1]
            levels.append([((a[0]+b[0])/2, (a[1]+b[1])/2) for a,b in zip(row,row[1:])])
        self._curve([row[0] for row in levels])
        self._curve([row[-1] for row in reversed(levels)])

    def _curveToOne(self, a, b, end):
        self._curve([self.points[-1], a, b, end])

    def _qCurveToOne(self, a, end):
        self._curve([self.points[-1], a, end])

    def _closePath(self):
        if len(self.points) >= 3:
            self.contours.append(Polygon(self.points).buffer(0))

    _endPath = _closePath


class Helvetica:
    def __init__(self, weight):
        path = Path(os.environ.get('POIESIS_HELVETICA', '/System/Library/Fonts/Helvetica.ttc'))
        if not path.is_file():
            raise ValueError('Block Text requires an installed Helvetica font collection. Set POIESIS_HELVETICA to its path.')
        self.font = TTFont(path, fontNumber={'regular':0,'bold':1}[weight])
        if 'fvar' in self.font:
            from fontTools.varLib.instancer import instantiateVariableFont
            self.font = instantiateVariableFont(self.font, {'wght': 700 if weight == 'bold' else 400})
        self.cmap = self.font.getBestCmap()
        self.glyphs = self.font.getGlyphSet()
        self.cap_height = self.font['glyf']['H'].yMax

    @lru_cache(maxsize=2048)
    def glyph(self, ch):
        name = self.cmap.get(ord(ch), '.notdef')
        return SimpleNamespace(name=name, width=self.font['hmtx'][name][0])

    @lru_cache(maxsize=2048)
    def outline(self, name):
        pen = OutlinePen(self.glyphs)
        self.glyphs[name].draw(pen)
        shape = Polygon()
        for ring in pen.contours:
            shape = shape.symmetric_difference(ring)
        return shape


@lru_cache(maxsize=2)
def font(weight):
    return Helvetica(weight)


def hatches(shape, opts):
    if shape.is_empty:
        return []
    left, top, right, bottom = shape.bounds
    corners = [(x,y) for x in (left,right) for y in (top,bottom)]
    pitch = opts.hatch_spacing_mm / 25.4
    paths = []

    def clip(points):
        source = LineString(points)
        clipped = shape.intersection(source)
        parts = getattr(clipped, 'geoms', [clipped])
        for part in parts:
            if part.geom_type == 'LineString' and not part.is_empty:
                paths.append(list(part.coords))

    if opts.hatch == 'parallel':
        angle = math.radians(opts.hatch_angle)
        u,v = math.cos(angle), math.sin(angle)
        along = [x*u+y*v for x,y in corners]
        normal = [-x*v+y*u for x,y in corners]
        count = math.ceil((max(normal)-min(normal))/pitch)
        if count > 100000:
            raise ValueError('Increase hatch spacing or reduce text size.')
        for i in range(count+1):
            offset = min(normal) + (i+.5)*pitch
            clip([(t*u-offset*v,t*v+offset*u) for t in (min(along)-pitch,max(along)+pitch)])
    else:
        cx = left + opts.spiral_center_x*(right-left)
        cy = top + opts.spiral_center_y*(bottom-top)
        growth = pitch/math.tau
        end = max(math.hypot(x-cx,y-cy) for x,y in corners)/growth
        theta = 0.
        points = [(cx,cy)]
        while theta < end:
            radius = growth*theta
            theta = min(end,theta + min(.2, math.sqrt(.008/max(radius,.001))))
            r = growth*theta
            points.append((cx+r*math.cos(theta),cy+r*math.sin(theta)))
            if len(points)>500000:
                raise ValueError('Increase spiral spacing or reduce text size.')
        clip(points)
    return paths


def render(lines, widths, opts, face, unit):
    from .text_source import _glyph_advance
    shapes = []
    max_width = max(widths, default=0.)
    for idx, (line,width) in enumerate(zip(lines,widths)):
        x = (max_width-width)*{'left':0,'center':.5,'right':1}[opts.align]
        baseline = idx*opts.line_spacing*opts.size_in
        for ch in line:
            shape = face.outline(face.glyph(ch).name)
            if not shape.is_empty:
                shapes.append(affinity.affine_transform(shape,[unit,0,0,-unit,x,baseline]))
            x += _glyph_advance(face,ch,unit,opts)
    return hatches(unary_union(shapes),opts)
