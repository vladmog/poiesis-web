"""Mesh import and camera-space vector rendering for CAD drawings.

Mesh coordinates are Z-up and centered in a unit sphere. Screen coordinates
are in a unit square with Y down. Depth is affine in screen coordinates
(reciprocal distance under perspective) so hidden line intervals are exact.
"""
from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
import math
from pathlib import Path
import struct

MAX_UPLOAD_MIB = 50
MAX_UPLOAD = MAX_UPLOAD_MIB * 1024 * 1024
UPLOAD_SIZE_ERROR = f"Choose a CAD model up to {MAX_UPLOAD_MIB} MiB"
MAX_TRIANGLES = 40_000
MIN_TARGET_FACES = 4


class NeedsSimplification(ValueError):
    """Valid model geometry exceeds the editor's detail budget."""



DEFAULTS = dict(projection="orthographic", azimuth=45, elevation=35.264, roll=0,
                focal_length=50, distance=4, target_x=0, target_y=0, target_z=0,
                style="shaded", light_azimuth=-45, light_elevation=55, fill_light=.18,
                clip_enabled=False, clip_axis="z", clip_position=0, clip_flip=False)
RANGES = dict(azimuth=(-180, 180), elevation=(-90, 90), roll=(-180, 180), focal_length=(12, 200),
              distance=(1.25, 12), target_x=(-2, 2), target_y=(-2, 2), target_z=(-2, 2),
              light_azimuth=(-180, 180), light_elevation=(-90, 90), fill_light=(0, 1),
              clip_position=(-1, 1))
EPS = 1e-10


def options(current=None, changes=None):
    result = {**DEFAULTS, **(current or {}), **(changes or {})}
    if result.keys() != DEFAULTS.keys():
        raise ValueError("Unknown CAD setting")
    for key, (low, high) in RANGES.items():
        value = result[key]
        if type(value) not in (int, float) or not low <= value <= high:
            raise ValueError(f"{key} must be between {low} and {high}")
    for key, choices in {"projection": ("orthographic", "perspective"),
                         "style": ("wireframe", "outline", "shaded"),
                         "clip_axis": ("x", "y", "z")}.items():
        if result[key] not in choices:
            raise ValueError(f"Choose a valid {key}")
    for key in ("clip_enabled", "clip_flip"):
        if type(result[key]) is not bool:
            raise ValueError(f"{key} must be true or false")
    return result


@dataclass
class Mesh:
    vertices: list
    faces: list
    edges: list
    source_faces: int = 0


def sub(a, b):
    return tuple(x-y for x, y in zip(a, b))


def dot(a, b):
    return sum(x*y for x, y in zip(a, b))


def cross(a, b):
    return (a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0])


def lerp(a, b, t):
    return tuple(x+(y-x)*t for x, y in zip(a, b))


def turn(a, b, c):
    return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])


def triangulate(vertices, indices):
    """Ear clipping preserves the boundary of a concave OBJ polygon."""
    if len(indices) == 3:
        yield tuple(indices)
        return
    if len(indices) > 256:
        raise ValueError("Triangulate OBJ faces with more than 256 corners before import")
    pts = [vertices[i] for i in indices]
    normal = [sum(cross(a,b)[axis] for a,b in zip(pts,pts[1:]+pts[:1])) for axis in range(3)]
    axis = max(range(3), key=lambda i:abs(normal[i]))
    flat = [tuple(x for j,x in enumerate(p) if j != axis) for p in pts]
    winding = 1 if sum(turn((0,0),a,b) for a,b in zip(flat,flat[1:]+flat[:1])) > 0 else -1
    ring = list(range(len(indices)))
    while len(ring) > 3:
        for j,k in enumerate(ring):
            i, n = ring[j-1], ring[(j+1)%len(ring)]
            a,b,c = flat[i],flat[k],flat[n]
            area = winding*turn(a,b,c)
            if area == 0:
                del ring[j]
                break
            if area < 0 or any(min(winding*turn(a,b,flat[t]),winding*turn(b,c,flat[t]),
                                   winding*turn(c,a,flat[t])) >= 0 for t in ring if t not in (i,k,n)):
                continue
            yield indices[i],indices[k],indices[n]
            del ring[j]
            break
        else:
            raise ValueError("Triangulate intersecting OBJ faces before import")
    yield tuple(indices[k] for k in ring)


def _format(data, filename):
    if not data or len(data) > MAX_UPLOAD:
        raise ValueError(UPLOAD_SIZE_ERROR)
    suffix = Path(filename).suffix.lower()
    if suffix not in (".obj", ".stl"):
        raise ValueError("Choose an OBJ or STL mesh")
    return suffix


def _binary_facets(data):
    count = struct.unpack_from("<I", data, 80)[0] if len(data)>=84 else 0
    return count if count and 84+50*count == len(data) else 0


def _coords(values):
    if len(values)!=3 or not all(math.isfinite(x) and abs(x)<=1e50 for x in values):
        raise ValueError("Model vertices must have three finite coordinates")
    return tuple(values)


def _obj_records(data):
    nv = 0
    for line in BytesIO(data):
        line = line.removeprefix(b"\xef\xbb\xbf").partition(b"#")[0]
        parts = line.split(None, 1)
        if not parts or parts[0] not in (b"v", b"f"):
            continue
        values = parts[1] if len(parts)>1 else b""
        if parts[0]==b"v":
            nv += 1
            yield "v", _coords([float(x) for x in values.split(None,3)[:3]])
        else:
            fields = values.split(None,256)
            if len(fields)>256:
                raise ValueError("Triangulate OBJ faces with more than 256 corners before import")
            raw = [int(x.partition(b"/")[0]) for x in fields]
            indices = [i-1 if i>=0 else nv+i for i in raw]
            if len(indices)<3 or any(i<0 or i>=nv for i in indices):
                raise ValueError("Invalid CAD face indices")
            yield "f", indices


def _stl_triangles(data):
    if _binary_facets(data):
        yield from struct.iter_unpack("<12x9f2x",memoryview(data)[84:])
        return
    triangle = None
    for line in BytesIO(data):
        parts = line.split(None,1)
        if not parts:
            continue
        tag = parts[0].lower()
        if tag==b"facet":
            if triangle is not None:
                raise ValueError("Missing STL endfacet")
            triangle = []
        elif tag==b"vertex":
            if triangle is None or len(triangle)>=9:
                raise ValueError("Invalid STL facet")
            triangle.extend(_coords([float(x) for x in parts[1].split()] if len(parts)>1 else []))
        elif tag==b"endfacet":
            if triangle is None or len(triangle)!=9:
                raise ValueError("An STL facet must contain three vertices")
            yield tuple(triangle)
            triangle = None
    if triangle is not None:
        raise ValueError("Incomplete STL facet")


def face_count(data: bytes, filename: str) -> int:
    """Read mesh complexity without building an editable mesh."""
    if _format(data, filename)==".stl":
        count = _binary_facets(data) or sum(1 for _ in _stl_triangles(data))
    else:
        count = sum(len(value)-2 for tag,value in _obj_records(data) if tag=="f")
    if not count:
        raise ValueError("The model contains no polygon faces")
    return count


def decode(data: bytes, filename: str, *, target_faces=None) -> Mesh:
    suffix = _format(data, filename)
    if target_faces is not None:
        if type(target_faces) is not int or not MIN_TARGET_FACES<=target_faces<=MAX_TRIANGLES:
            raise ValueError(f"Choose a triangle budget from {MIN_TARGET_FACES} to {MAX_TRIANGLES:,}")
        if face_count(data,filename)<=target_faces:
            try:
                return _exact(data,suffix)
            except NeedsSimplification:
                pass  # A sparse OBJ may still exceed the raw vertex budget.
        from .cad_simplify import simplify
        return simplify(data,suffix,target_faces)
    return _exact(data,suffix)


def _exact(data,suffix):
    vertices, faces, edges = [], [], set()
    lookup = {}

    def face(indices):
        if len(faces)+len(indices)-2 > MAX_TRIANGLES:
            raise NeedsSimplification("Simplify the mesh to 40,000 triangles or fewer")
        faces.extend(triangulate(vertices, indices))
        edges.update(tuple(sorted((a,b))) for a,b in zip(indices,indices[1:]+indices[:1]) if a!=b)

    if suffix == ".obj":
        for tag,value in _obj_records(data):
            if tag=="v":
                if len(vertices)>=150_000:
                    raise NeedsSimplification("Simplify the mesh to 150,000 vertices or fewer")
                vertices.append(value)
            else:
                face(value)
    else:
        if _binary_facets(data)>MAX_TRIANGLES:
            raise NeedsSimplification("Simplify the mesh to 40,000 triangles or fewer")
        for tri in _stl_triangles(data):
            indices = []
            for i in (0,3,6):
                coords = _coords(tri[i:i+3])
                index = lookup.get(coords)
                if index is None:
                    index = len(vertices)
                    vertices.append(coords)
                    lookup[coords] = index
                indices.append(index)
            face(indices)
    if not faces:
        raise ValueError("The model contains no polygon faces")
    # Ignore unreferenced OBJ vertices when framing the camera.
    used = sorted({i for tri in faces for i in tri})
    pts = [vertices[i] for i in used]
    center = [(min(col)+max(col))/2 for col in zip(*pts)]
    radius = max(math.dist(p,center) for p in pts)
    if radius == 0:
        raise ValueError("The mesh has zero extent")
    pts = [tuple((v-c)/radius for v,c in zip(p,center)) for p in pts]
    ids = {old:new for new,old in enumerate(used)}
    return Mesh(pts,[tuple(ids[i] for i in tri) for tri in faces],
                sorted((ids[a],ids[b]) for a,b in edges if a in ids and b in ids), len(faces))


def direction(az, el):
    a,e = math.radians(az),math.radians(el)
    return math.sin(a)*math.cos(e),-math.cos(a)*math.cos(e),math.sin(e)


def cut(poly, distances):
    result = []
    for a,b,da,db in zip(poly[-1:]+poly[:-1],poly,distances[-1:]+distances[:-1],distances):
        if (da<0) != (db<0):
            result.append(lerp(a,b,da/(da-db)))
        if db >= 0:
            result.append(b)
    return result


def trim_segment(a,b,planes):
    lo,hi = 0.,1.
    for plane in planes:
        da,db = plane(a),plane(b)
        if da < 0 and db < 0:
            return None
        if da < 0:
            lo = max(lo,da/(da-db))
        elif db < 0:
            hi = min(hi,da/(da-db))
    return (lerp(a,b,lo),lerp(a,b,hi)) if hi-lo > EPS else None


SCREEN = (lambda p:p[0],lambda p:1-p[0],lambda p:p[1],lambda p:1-p[1])


class Surface:
    def __init__(self, poly, dark):
        self.poly, self.dark = poly, dark
        # Choose the best-conditioned projected triple after clipping.
        a = poly[0]
        b,c = max(zip(poly[1:-1],poly[2:]),key=lambda bc:abs(turn(a,*bc)))
        area = turn(a,b,c)
        self.valid = abs(area)>EPS
        if not self.valid:
            return
        self.dx = ((b[2]-a[2])*(c[1]-a[1])-(c[2]-a[2])*(b[1]-a[1]))/area
        self.dy = ((b[0]-a[0])*(c[2]-a[2])-(c[0]-a[0])*(b[2]-a[2]))/area
        self.base = a[2]-self.dx*a[0]-self.dy*a[1]
        self.sides = list(zip(poly[-1:]+poly[:-1],poly)) if area>0 else list(zip(poly,poly[-1:]+poly[:-1]))

    def depth(self,x,y):
        return self.base+self.dx*x+self.dy*y

    def occludes(self,a,b):
        lo,hi = 0.,1.
        # Clip the line to the projected face and to the portion behind it.
        near_a,near_b = self.depth(*a[:2])-a[2]-1e-8,self.depth(*b[:2])-b[2]-1e-8
        if max(near_a,near_b)<=0:
            return None
        distances = [(near_a,near_b)]
        # Points on shared or silhouette edges can fall a few ulps outside
        # the projection when the camera is exactly axis-aligned.
        distances.extend((turn(p,q,a)+1e-13,turn(p,q,b)+1e-13) for p,q in self.sides)
        for start,end in distances:
            if start < 0 and end < 0:
                return None
            if start < 0:
                lo = max(lo,start/(start-end))
            elif end < 0:
                hi = min(hi,start/(start-end))
            if lo+EPS>=hi:
                return None
        return lo,hi


class Scene:
    """Screen-space bins limit hidden-line tests to overlapping surfaces."""
    def __init__(self):
        self.bins = {}
        self.work = 0

    def cells(self,points):
        xs,ys = zip(*[p[:2] for p in points])
        def cells(values):
            return range(max(0,int(min(values)*24)),min(23,int(max(values)*24))+1)
        return ((x,y) for x in cells(xs) for y in cells(ys))

    def charge(self,cost):
        self.work += cost
        if self.work > 3_000_000:
            raise NeedsSimplification("This CAD view is too dense. Simplify the mesh or choose wireframe")

    def add(self,surface):
        for cell in self.cells(surface.poly):
            self.charge(1)
            self.bins.setdefault(cell,[]).append(surface)

    def visible(self,a,b):
        candidates = set()
        for cell in self.cells((a,b)):
            nearby = self.bins.get(cell,())
            self.charge(len(nearby))
            candidates.update(nearby)
        intervals = sorted(hit for s in candidates if (hit:=s.occludes(a,b)))
        start = 0.
        for lo,hi in intervals:
            if lo > start+EPS:
                yield lerp(a,b,start)[:2],lerp(a,b,lo)[:2]
            start = max(start,hi)
        if start < 1-EPS:
            yield lerp(a,b,start)[:2],b[:2]


def render(mesh: Mesh, opts=None):
    o = options(opts)
    target = tuple(o['target_'+axis] for axis in 'xyz')
    back = direction(o['azimuth'],o['elevation'])
    right = direction(o['azimuth']+90,0)
    up = cross(back,right)
    if o['roll']:
        angle = math.radians(o['roll'])
        c, s = math.cos(angle), math.sin(angle)
        right, up = (tuple(c*r + s*u for r,u in zip(right, up)),
                     tuple(c*u - s*r for r,u in zip(right, up)))
    perspective = o['projection']=='perspective'
    distance = o['distance']
    planes = []
    if o['clip_enabled']:
        axis = 'xyz'.index(o['clip_axis'])
        planes.append(lambda p:(p[axis]-o['clip_position'])*(-1 if o['clip_flip'] else 1))
    depth = lambda p:distance-dot(sub(p,target),back)
    planes.append(lambda p:depth(p)-.02)

    def project(p):
        v = sub(p,target)
        z = depth(p)
        scale = o['focal_length']/36/z if perspective else 1.8/distance
        return .5+dot(v,right)*scale,.5-dot(v,up)*scale,1/z if perspective else -z

    scene = Scene()
    light = direction(o['light_azimuth'],o['light_elevation'])
    surfaces, cuts = [], set()
    lines = []
    wire = o['style']=='wireframe'
    shaded = o['style']=='shaded'
    eye = tuple(t+d*distance for t,d in zip(target,back))
    edge_faces = {}
    if not wire or o['clip_enabled']:
        for indices in mesh.faces:
            tri = [mesh.vertices[i] for i in indices]
            normal = cross(sub(tri[1],tri[0]),sub(tri[2],tri[0]))
            length = math.hypot(*normal)
            if length < EPS:
                continue
            toward_eye = sub(eye,tri[0]) if perspective else back
            facing = dot(normal,toward_eye)
            if shaded:
                unit = tuple(n/length for n in normal)
                for i,j in zip(indices,indices[1:]+indices[:1]):
                    edge_faces.setdefault((min(i,j),max(i,j)),[]).append((unit,facing,i<j))
            poly = tri
            for index,plane in enumerate(planes):
                ds = [plane(p) for p in poly]
                if min(ds)<0:
                    poly = cut(poly,ds)
                    if len(poly)<3:
                        break
                    if index==0 and o['clip_enabled']:
                        section = [p for p in poly if abs(plane(p))<1e-9]
                        if len(section)>=2:
                            cuts.add(tuple(sorted((section[0],section[-1]))))
            if wire or len(poly)<3:
                continue
            image = [project(p) for p in poly]
            for plane in SCREEN:
                ds = [plane(p) for p in image]
                if min(ds)<0:
                    image = cut(image,ds)
                if len(image)<3:
                    break
            if len(image)<3:
                continue
            # Two-sided sheets and files with mixed face winding remain usable.
            if facing < 0:
                length = -length
            dark = (1-o['fill_light'])*(1-max(0,min(1,dot(normal,light)/length)))
            face = Surface(image,dark)
            if face.valid:
                surfaces.append(face)
                scene.add(face)

    def edge(a,b,clip_planes):
        segment = trim_segment(a,b,clip_planes)
        if segment:
            projected = trim_segment(*[project(p) for p in segment],SCREEN)
            if projected and math.dist(projected[0][:2],projected[1][:2])>EPS:
                if wire:
                    lines.append([projected[0][:2],projected[1][:2]])
                else:
                    lines.extend([p,q] for p,q in scene.visible(*projected) if math.dist(p,q)>1e-7)

    crease = math.cos(math.radians(25))
    for i,j in mesh.edges:
        adjacent = edge_faces.get((i,j),())
        if shaded and len(adjacent)==2:
            (n1,f1,forward1),(n2,f2,forward2) = adjacent
            # Adjacent triangles normally traverse their shared edge in opposite
            # directions. Correct locally for meshes with inconsistent winding.
            sign = -1 if forward1==forward2 else 1
            smooth = sign*dot(n1,n2) > crease
            silhouette = (f1>0) != (sign*f2>0)
            if smooth and not silhouette:
                continue
        edge(mesh.vertices[i],mesh.vertices[j],planes)
    for a,b in sorted(cuts):
        edge(a,b,planes[1:])  # A section segment already lies on the user plane.
    if o['style']=='shaded':
        # One global hatch lattice: equally lit adjacent faces join into long
        # pen strokes. The shadow tone changes the spacing on each surface.
        rows = {}
        for face in surfaces:
            if face.dark < .06:
                continue
            stride = max(1,round(1/face.dark))
            ys = [p[1] for p in face.poly]
            for row in range(max(1,math.ceil(min(ys)*100)), math.ceil(max(ys)*100)):
                if row%stride:
                    continue
                y = row/100
                xs = [a[0]+(b[0]-a[0])*(y-a[1])/(b[1]-a[1]) for a,b in face.sides
                      if min(a[1],b[1])<=y<max(a[1],b[1])]
                if len(xs)<2:
                    continue
                left,right_x = min(xs),max(xs)
                if right_x-left<EPS:
                    continue
                for a,b in scene.visible((left,y,face.depth(left,y)),(right_x,y,face.depth(right_x,y))):
                    rows.setdefault(row,[]).append((a[0],b[0]))
        for row,spans in sorted(rows.items()):
            left,end = math.inf,-math.inf
            for start,stop in sorted(spans):
                if start>end+EPS:
                    if left<=end:
                        lines.append([(left,row/100),(end,row/100)])
                    left = start
                end = max(end,stop)
            lines.append([(left,row/100),(end,row/100)])
    return lines
