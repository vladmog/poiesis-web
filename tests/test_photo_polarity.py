"""Verify ink placement independently of the inspector and graph controls."""
import base64
from io import BytesIO

import pytest
from PIL import Image, ImageOps

from poiesis import photo_source
from tests.test_api import client


@pytest.mark.parametrize("style", ["waves", "spiral", "stipple", "scribble"])
def test_light_ink_matches_negative_without_modifying_source(style):
    image = Image.linear_gradient("L").resize((96, 64))
    original = image.tobytes()
    opts = photo_source.options({"style": style, "contrast": 1.65})
    inverse = photo_source.options(opts, {"polarity": "light_on_dark"})
    light = photo_source.render(image, 3, 2, inverse)
    assert light and light == photo_source.render(ImageOps.invert(image), 3, 2, opts)
    assert light != photo_source.render(image, 3, 2, opts)
    assert image.tobytes() == original


def test_photo_polarity_roundtrip(client):
    def ok(response):
        assert response.is_success, response.text
        return response.json()

    slug = ok(client.get("/api/project"))["project"]["slug"]
    url = f"/api/projects/{slug}/composition"
    image = Image.new("RGBA", (90, 30))
    image.paste("black", (0, 0, 30, 30))
    image.paste("white", (30, 0, 60, 30))
    raw = BytesIO()
    image.save(raw, format="PNG")
    source = {"type": "photo", "data_base64": base64.b64encode(raw.getvalue()).decode(),
              "options": {"style": "stipple", "polarity": "light_on_dark"}}
    patch = {"areas": [{"key": "sheet", "kind": "paper",
                        "rect": {"x": 1, "y": 1, "width": 3, "height": 1, "unit": "in"}}],
             "elements": [{"key": "portrait", "parent": "sheet", "source": source}]}
    preview = ok(client.post(url + "/preview", json=patch))
    light = preview["plan"]["polylines"]
    assert light and all(2 <= line[0][0] <= 3 for line in light)
    ok(client.post(url + "/apply", json={**patch, "base_revision": preview["revision"]}))
    art = ok(client.get(url))["artworks"][0]
    assert art["members"][0]["photo_options"]["polarity"] == "light_on_dark"
    route = "/api/artwork/" + art["id"] + "/photo"
    for mode in ("dark_on_light", "light_on_dark"):
        ok(client.put(route, json={"polarity": mode}))
        paths = ok(client.post("/api/plan", json={"estimate": False}))["polylines"]
        if mode == "dark_on_light":
            assert paths and all(1 <= line[0][0] <= 2 for line in paths)
        else:
            assert paths == light

    graph = {"nodes": [{"id": "capture", "kind": "capture", "settings": {"ids": [art["id"]]}},
                       {"id": "marks", "kind": "photo_stipple", "settings": {"polarity": "light_on_dark"}}],
             "wires": [{"source": "capture", "target": "marks", "port": "photo"}]}
    result = ok(client.post(f"/api/projects/{slug}/visual-graph/preview?inspect=marks", json=graph))
    assert not result["errors"]
    assert result["ink"] and all(2 <= line[0][0] <= 3 for line in result["ink"])
