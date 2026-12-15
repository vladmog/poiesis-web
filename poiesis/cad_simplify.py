"""Bounded spatial vertex clustering for editable CAD import proxies.

Keep the source triangles in packed arrays. Trial grids retain at most the
requested number of faces, so a large STL never needs a full Python mesh.
"""
from array import array
import math

from .cad_source import Mesh, _obj_records, _stl_triangles, cross, sub, triangulate


class _Points:
    """Compact random access to OBJ vertices for concave polygon triangulation."""

    def __init__(self):
        self.xyz = array('d')

    def __getitem__(self, i):
        return self.xyz[3*i:3*i+3]


def _triangle_reader(data, suffix):
    if suffix == ".stl":
        return lambda: _stl_triangles(data)

    points = _Points()
    faces = array('I')
    for kind, value in _obj_records(data):
        if kind == 'v':
            points.xyz.extend(value)
        else:
            for tri in triangulate(points, value):
                faces.extend(tri)

    def triangles():
        it = iter(faces)
        for a,b,c in zip(it,it,it):
            yield (*points[a], *points[b], *points[c])
    return triangles


MAX_COORD = 65535


def _pack(triangles):
    """16-bit fixed point per axis, inside the original reference frame."""
    lo = [math.inf]*3
    hi = [-math.inf]*3
    for tri in triangles():
        if not all(-1e50 <= x <= 1e50 for x in tri):
            raise ValueError("Model vertices must have three finite coordinates")
        for axis in range(3):
            a,b,c = tri[axis],tri[axis+3],tri[axis+6]
            lo[axis] = min(lo[axis],a,b,c)
            hi[axis] = max(hi[axis],a,b,c)
    if not math.isfinite(lo[0]):
        raise ValueError("The model contains no polygon faces")
    spans = [b-a for a,b in zip(lo,hi)]
    if max(spans)==0:
        raise ValueError("The mesh has zero extent")
    cx,cy,cz = [(a+b)/2 for a,b in zip(lo,hi)]
    ox,oy,oz = lo
    sx,sy,sz = [MAX_COORD/extent if extent else 0 for extent in spans]
    radius_sq = 0.
    packed = array('Q')
    for tri in triangles():
        for i in (0,3,6):
            x,y,z = tri[i:i+3]
            radius_sq = max(radius_sq,(x-cx)**2+(y-cy)**2+(z-cz)**2)
            qx,qy,qz = round((x-ox)*sx),round((y-oy)*sy),round((z-oz)*sz)
            packed.append((qx<<32)|(qy<<16)|qz)
    return packed,spans,math.sqrt(radius_sq)


class _Grid:
    def __init__(self,spans,resolution):
        # Preserve at least two sides of a thin nonzero dimension.
        widths = [max(1, round(resolution*s/max(spans))) if s else 0 for s in spans]
        self.tables = [array('Q',(((v*w+MAX_COORD//2)//MAX_COORD)<<shift
                                   for v in range(MAX_COORD+1)))
                       for w,shift in zip(widths,(32,16,0))]

    def faces(self, points, budget):
        tx,ty,tz = self.tables
        faces = {}
        it = iter(points)
        for a,b,c in zip(it,it,it):
            ca = tx[a>>32]|ty[(a>>16)&65535]|tz[a&65535]
            cb = tx[b>>32]|ty[(b>>16)&65535]|tz[b&65535]
            if ca == cb:
                continue
            cc = tx[c>>32]|ty[(c>>16)&65535]|tz[c&65535]
            if ca != cc and cb != cc:
                # Store one triangle even if coincident surfaces have opposite windings.
                key = tuple(sorted((ca,cb,cc)))
                faces.setdefault(key,(ca,cb,cc))
                if len(faces)>budget:
                    return None
        return list(faces.values())

    def mesh(self, facets, packed, spans, radius):
        ids = dict.fromkeys(cell for face in facets for cell in face)
        # Only cells contributing to surviving faces need coordinates.
        sums = {cell:[0,0,0,0,0] for cell in ids}
        tx,ty,tz = self.tables
        for p in packed:
            x,y,z = p>>32,(p>>16)&65535,p&65535
            acc = sums.get(tx[x]|ty[y]|tz[z])
            if acc is not None:
                acc[0] += x
                acc[1] += y
                acc[2] += z
                acc[3] += 1
                acc[4] |= ((x==0) | ((x==MAX_COORD)<<1) | ((y==0)<<2) |
                           ((y==MAX_COORD)<<3) | ((z==0)<<4) | ((z==MAX_COORD)<<5))
        vertices = []
        for cell,(x,y,z,n,extremes) in sums.items():
            coords = []
            for axis,value in enumerate((x,y,z)):
                mean = value/n
                # Protect the source's outer dimensions and axis-aligned corners.
                if extremes & (1<<(2*axis)):
                    mean = 0
                elif extremes & (2<<(2*axis)):
                    mean = MAX_COORD
                coords.append((mean/MAX_COORD-.5)*spans[axis]/radius)
            ids[cell] = len(vertices)
            vertices.append(tuple(coords))
        faces,edges = [],set()
        for a,b,c in facets:
            i,j,k = ids[a],ids[b],ids[c]
            if math.hypot(*cross(sub(vertices[j],vertices[i]),sub(vertices[k],vertices[i])))<1e-14:
                continue
            faces.append((i,j,k))
            edges.update((min(a,b),max(a,b)) for a,b in ((i,j),(j,k),(k,i)))
        if not faces:
            raise ValueError("No surfaces survived. Increase the triangle budget")
        return Mesh(vertices,faces,sorted(edges),len(packed)//3)


def simplify(data, suffix, target_faces):
    packed,spans,radius = _pack(_triangle_reader(data,suffix))
    # First estimate based on a sheet (two triangles per occupied grid cell).
    # Expand/contract to bracket the budget, then refine within that bracket.
    # If many source triangles coincide, even the finest grid may fit.
    best = None
    low, high = 0, None
    resolution = max(1,round(math.sqrt(target_faces/2)))
    for _ in range(20):
        grid = _Grid(spans,resolution)
        facets = grid.faces(packed,target_faces)
        if facets is None:
            high = resolution
        else:
            low = resolution
            if facets and (best is None or len(facets)>len(best[1])):
                best = grid,facets
            if len(facets)>=.92*target_faces or resolution==MAX_COORD:
                break
        if high is None:
            ratio = math.sqrt(target_faces/max(1,len(facets)))
            resolution = min(MAX_COORD, max(resolution+1,round(resolution*min(8,max(1.4,ratio)))))
        elif high-low>1:
            resolution = (low+high)//2
        else:
            break
    if best is None:
        raise ValueError("No surfaces fit that triangle budget. Increase detail")
    grid,facets = best
    return grid.mesh(facets,packed,spans,radius)
