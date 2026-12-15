import math
import struct

import pytest

from poiesis import cad_source as cad


def annulus(n=192, m=12):
    """A flat annulus, with faces too fine to distinguish at plot scale."""
    vertices = []
    faces = []
    for i in range(n):
        angle = 2*math.pi*i/n
        for j in range(m+1):
            radius = .5+j/(2*m)
            vertices.append((radius*math.cos(angle),radius*math.sin(angle),0.))
    for i in range(n):
        for j in range(m):
            a,b = i*(m+1)+j, ((i+1)%n)*(m+1)+j
            faces.extend(((a,b,b+1),(a,b+1,a+1)))
    return vertices,faces


def encode(vertices,faces,suffix):
    if suffix=="obj":
        return ("\n".join("v %s %s %s"%p for p in vertices)+"\n"+
                "\n".join("f %d %d %d"%tuple(i+1 for i in tri) for tri in faces)).encode()
    data = bytearray(84)
    struct.pack_into("<I",data,80,len(faces))
    for i,j,k in faces:
        data.extend(struct.pack("<12fH",0,0,1,*vertices[i],*vertices[j],*vertices[k],0))
    return bytes(data)


@pytest.mark.parametrize("suffix",["stl","obj"])
def test_budget_determinism_and_preserved_hole(suffix):
    vertices,faces = annulus()
    data = encode(vertices,faces,suffix)
    name = "ring."+suffix
    assert cad.face_count(data,name)==len(faces)
    coarse = cad.decode(data,name,target_faces=200)
    fine = cad.decode(data,name,target_faces=800)
    assert 0<len(coarse.faces)<=200<len(fine.faces)<=800
    assert coarse.source_faces==fine.source_faces==len(faces)
    assert coarse==cad.decode(data,name,target_faces=200)
    for axis in (0,1):
        assert [min(v[axis] for v in fine.vertices),max(v[axis] for v in fine.vertices)]==pytest.approx([-1,1])
    for triangle in fine.faces:
        a,b,c = [fine.vertices[i] for i in triangle]
        assert not (min(cad.turn(a,b,(0,0)),cad.turn(b,c,(0,0)),cad.turn(c,a,(0,0)))>=0 or
                    max(cad.turn(a,b,(0,0)),cad.turn(b,c,(0,0)),cad.turn(c,a,(0,0)))<=0)
    assert cad.render(fine,{"style":"outline","elevation":90})


def test_oversized_binary_and_original_allowed_mesh():
    vertices,faces = annulus(256,80)
    data = encode(vertices,faces,"stl")
    assert cad.face_count(data,"ring.stl")==40960
    with pytest.raises(cad.NeedsSimplification):
        cad.decode(data,"ring.stl")
    mesh = cad.decode(data,"ring.stl",target_faces=1800)
    assert 0<len(mesh.faces)<=1800
    assert mesh.source_faces==40960

    quad = b"v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4"
    assert cad.decode(quad,"quad.obj",target_faces=4)==cad.decode(quad,"quad.obj")
    assert len(cad.decode(quad,"quad.obj",target_faces=4).edges)==4
    for budget in (0,3,False,40_001,4.5):
        with pytest.raises(ValueError, match="budget"):
            cad.decode(quad,"quad.obj",target_faces=budget)
