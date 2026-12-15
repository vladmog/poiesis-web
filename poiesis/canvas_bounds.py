"""Disposable, project-local bounds from the last complete canvas plan."""
import base64
from io import BytesIO
from PIL import Image, ImageDraw
import hashlib
import json
import math
from uuid import uuid4

from . import generators, path_cache, photo_source
from .geometry import bbox

FILE = ".canvas-bounds.json"


def signature(project, travel):
    # Selection and project naming do not affect any pen paths.
    artworks = project.artworks.to_list()
    for art in artworks:
        for member in art["members"]:
            if "photo_options" in member:
                member["photo_options"] = photo_source.cache_options(member["photo_options"])
    areas = project.areas.to_list()
    inputs = [path_cache.FORMAT, travel, areas, artworks,
              vars(project.plotter_pose)]
    if any(e["type"] == "fluted_glass" for owner in areas + artworks for e in owner.get("effects", [])):
        inputs.append("fluted-glass-curves-v2")
    if project.visual_graph and project.visual_graph.get('enabled',True):
        inputs.extend((project.visual_graph,project.variables))
    if project.project_script and project.project_script["enabled"]:
        inputs.extend((project.project_script, project.variables))
    for directory in (project.path / "assets", project.path / "generators",
                      generators.shared_dir(), generators.ROOT / "data"):
        inputs.append(path_cache.directory_stamp(directory))
    return hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()


def reusable_drawings(project):
    try:
        ids = {m.generator for art in project.artworks.ordered()
               for m in art.members if m.generator}
        for gid in ids:
            rec = generators.get(gid, project.path)
            if not rec.ok or not rec.cacheable:
                return False
    except (generators.GeneratorError, OSError):
        return False
    return True


def opening(project, travel):
    try:
        entry = json.loads((project.path / FILE).read_text())
        box = entry["box"]
        if (len(box) == 4 and all(math.isfinite(v) for v in box)
                and box[0] <= box[2] and box[1] <= box[3]
                and entry["signature"] == signature(project, travel)
                and reusable_drawings(project)):
            return entry
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return None


def read(project, travel):
    entry = opening(project, travel)
    return entry["box"] if entry else None


def ink_preview(pieces, box, stroke_mm, excluded):
    """Low-resolution luminance mask in document coordinates, for first paint only."""
    pad = max(.01, stroke_mm / 25.4)
    left, top, right, bottom = box
    left, top = left-pad, top-pad
    w, h = right+pad-left, bottom+pad-top
    scale = min(128, 1600/max(w,h))
    size = (max(1, math.ceil(w*scale)), max(1, math.ceil(h*scale)))
    image = Image.new("L", size)
    brush = ImageDraw.Draw(image)
    for piece in sorted(pieces, key=lambda p:p["artwork"] not in excluded):
        value = 97 if piece["artwork"] in excluded else 255
        for line in piece["polylines"]:
            if len(line)>1:
                brush.line([((x-left)*scale,(y-top)*scale) for x,y in line],
                           fill=value, width=max(1,round(scale*stroke_mm/25.4)))
    png = BytesIO()
    image.save(png, format="PNG")
    return {"x":left, "y":top, "w":size[0]/scale, "h":size[1]/scale,
            "png":base64.b64encode(png.getvalue()).decode("ascii")}


def save(project, key, pieces, stroke_mm=.3):
    outlines = []
    for piece in pieces:
        for box in (piece["placement_bounds"], bbox(piece["polylines"])):
            if box:
                outlines.append([box[:2], box[2:]])
    box = bbox(outlines)
    if box is None:
        return
    tmp = project.path / f"{FILE}.{uuid4().hex}.tmp"
    try:
        target = project.path / FILE
        if target.is_file():
            try:
                old = json.loads(target.read_bytes())
                if old.get("signature") == key and old.get("stroke_mm") == stroke_mm:
                    return
            except (ValueError, AttributeError):
                pass
        entry = {"signature": key, "box": box, "stroke_mm": stroke_mm}
        if sum(len(p["polylines"]) for p in pieces) > 300:
            excluded = {a.id for a in project.artworks.ordered()
                        if not a.enabled or (a.area and project.areas.area_excluded(a.area))}
            entry["ink"] = ink_preview(pieces, box, stroke_mm, excluded)
        tmp.write_text(json.dumps(entry))
        tmp.replace(project.path / FILE)
    except OSError:
        tmp.unlink(missing_ok=True)
