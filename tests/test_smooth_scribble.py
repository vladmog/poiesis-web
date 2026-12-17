import base64
from io import BytesIO
import math

import pytest
from PIL import Image

from poiesis import photo_source
from tests.test_api import client


def turns(line):
    angles = [math.atan2(y2-y, x2-x) for (x,y),(x2,y2) in zip(line,line[1:])]
    return sorted(abs(math.remainder(b-a, math.tau)) for a,b in zip(angles,angles[1:]))


@pytest.mark.parametrize("polarity", ["light_on_dark", "dark_on_light"])
def test_curve(polarity):
    image = Image.linear_gradient("L")
    opts = photo_source.options({"style":"scribble","polarity":polarity})
    original, = photo_source.render(image,3,2,opts)
    assert [original] == photo_source.render(image,3,2,{**opts,"smoothness":0})
    for amount in (.5, 1):
        smooth, = photo_source.render(image,3,2,{**opts,"smoothness":amount})
        assert smooth[0] == original[0]
        assert len(original) < len(smooth) < 10*len(original)
        assert all(0<=x<=3 and 0<=y<=2 for x,y in smooth)
        assert turns(smooth)[int(.9*(len(smooth)-2))] < turns(original)[int(.9*(len(original)-2))]/2
    with pytest.raises(ValueError):
        photo_source.options(opts, {"smoothness":1.1})


def test_edit_and_graph(client):
    raw=BytesIO()
    Image.linear_gradient("L").save(raw, format="PNG")
    source={"type":"photo","data_base64":base64.b64encode(raw.getvalue()).decode(),
            "options":{"style":"scribble","smoothness":.75}}
    body={"areas":[{"key":"page","kind":"paper","rect":{"x":0,"y":0,"width":2,"height":2,"unit":"in"}}],
          "elements":[{"key":"portrait","parent":"page","source":source}]}
    url="/api/projects/"+client.get("/api/project").json()["project"]["slug"]
    result=client.post(url+"/composition/preview", json=body).json()
    assert client.post(url+"/composition/apply",json={**body,"base_revision":result["revision"]}).is_success
    aid=result["refs"]["portrait"]["id"]
    assert client.put("/api/artwork/"+aid+"/photo",json={"smoothness":0}).is_success
    graph={"nodes":[{"id":"input","kind":"capture","settings":{"ids":[aid]}},
                    {"id":"draw","kind":"photo_scribble","settings":{}}],
           "wires":[{"source":"input","target":"draw","port":"photo"}]}
    def preview():
        out=client.post(url+"/visual-graph/preview?inspect=draw",json=graph).json()
        assert not out["errors"]
        return out["ink"]
    original=preview()
    graph["nodes"][1]["settings"]["smoothness"]=.75
    smooth=preview()
    assert smooth and len(smooth[0])>len(original[0])
