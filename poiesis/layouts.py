"""Convert reusable arrangements into ordinary editable composition nodes."""
from collections import Counter
import json
from pathlib import Path
from uuid import uuid4

from . import store
from .areas import express_within, project_into, rect_to_quad
from .geometry import bbox
from .region_shapes import edge_frame, edges
from .net_tabs import glue_tabs

NETS = json.loads((Path(__file__).resolve().parent / "static/folding-nets.json").read_text())


def library():
    return store.projects_dir() / ".region-layouts"


def catalog(include_collections=False):
    entries = [{"id":name, "name":name, "net":True} for name in NETS]
    for path in sorted(library().glob("*.json")):
        data = json.loads(path.read_text())
        if data.get("bundle") and not include_collections:
            continue
        roots = [a for a in data["areas"] if not a["parent"]]
        is_net = not data.get("bundle") and len(roots)==1 and bool(roots[0].get("net_template"))
        entries.append({"id":path.stem, "name":data["name"], "net":is_net,"saved":True})
    return entries


def roots(project, ids):
    chosen = set(ids)
    if not chosen or any(i not in project.areas or project.areas.get(i).kind != "region" for i in chosen):
        raise ValueError("Select regions to group or save.")
    return [a for a in project.areas.ordered() if a.id in chosen and chosen.isdisjoint(project.areas.ancestors(a.id))]


def save(project, name, ids):
    selected = {a.id for a in roots(project,ids)}
    areas = project.areas
    rows = []
    for a in areas.ordered():
        if a.id not in selected and selected.isdisjoint(areas.ancestors(a.id)):
            continue
        rows.append({"id":a.id, "name":a.name, "parent":None if a.id in selected else a.parent,
                     "quad":areas.resolve_checked(a.id), "outline_uv":a.outline_uv,
                     "top_edge":a.top_edge,"seams":a.seams,"net_template":net_template(project,a)})
    path = library()
    path.mkdir(exist_ok=True)
    key = uuid4().hex
    tmp = path / (key+".tmp")
    try:
        tmp.write_text(json.dumps({"name":name,"areas":rows}))
        tmp.replace(path / (key+".json"))
    finally:
        tmp.unlink(missing_ok=True)
    return {"id":key,"name":name}


def net_template(project, area):
    if area.net_template:
        return area.net_template
    if area.kind != "region" or area.seams:
        return None
    # Projects saved before guide parameters identified faces by signed seams.
    faces = [tuple(a.seams) for a in project.areas.areas.values() if a.parent == area.id and a.seams]
    if faces:
        for name, definitions in NETS.items():
            if sorted(faces) == sorted(tuple(face["seams"]) for face in definitions):
                return name
    return None


def guide_drawings(project, area, guide):
    old_keys = {key+"-"+guide.title() for key, ref in project.composition_refs.items()
                if ref == {"kind":"area","id":area.id}}
    old_ids = {project.composition_refs[k]["id"] for k in old_keys if k in project.composition_refs}
    return [a for a in project.artworks.items.values() if a.area==area.id and (a.net_guide==guide or a.id in old_ids)]


def guide_geometry(template, tabbed):
    faces = NETS[template]
    counts = Counter(tuple(sorted((tuple(a), tuple(b))))
                     for face in faces for a, b in edges(face["points"]))
    tabs = glue_tabs(faces) if tabbed else {}
    return {
        "cut": [edge for edge, count in counts.items() if count == 1 and edge not in tabs],
        "fold": [edge for edge, count in counts.items() if count == 2 or edge in tabs],
        "tabs": list(tabs.values()),
    }


def guide_element(role, lines, frame_bounds, prefix):
    # Keep the faces' placement frame fixed. Outboard tabs use UV coordinates
    # beyond its sides, just like a drawing moved past the edge of a region.
    left, top, right, bottom = frame_bounds
    x0, y0, x1, y1 = bbox(lines)
    frame = rect_to_quad((x0-left)/(right-left), (y0-top)/(bottom-top),
                         (x1-x0)/(right-left), (y1-y0)/(bottom-top))
    paths = ["M " + " L ".join(f"{x} {y}" for x, y in line) for line in lines]
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{x0} {y0} {x1-x0} {y1-y0}">'
           f'<path d="{" ".join(paths)}" fill="none" stroke="black"/></svg>')
    return {"key":prefix+"-"+role.title(), "parent":prefix,
            "name":{"cut":"Cut lines", "fold":"Fold lines", "tabs":"Glue tabs"}[role],
            "net_guide":role, "source":{"type":"svg", "svg":svg},
            "placement":{"canvas_frame":frame, "fit_mode":"stretch"}}


def enabled_guides(guides, tabbed):
    return {"cut":guides in ("cut", "both"), "fold":guides in ("fold", "both"), "tabs":tabbed}


def net_frame(template):
    return bbox([edge_frame(face["points"], 0)[0] for face in NETS[template]])


def edit_guides(project, area, name, req, root, prefix):
    tabbed = area.net_glue_tabs if req.glue_tabs is None else req.glue_tabs
    existing = {role:guide_drawings(project, area, role) for role in ("cut","fold","tabs")}
    enabled = enabled_guides(req.guides, tabbed)
    if req.guides is None:
        for role in ("cut","fold"):
            enabled[role] = any(art.enabled for art in existing[role])
    geometry = guide_geometry(name, tabbed)
    previous = guide_geometry(name, area.net_glue_tabs) if tabbed != area.net_glue_tabs else geometry
    bounds = net_frame(name)
    keys = {v["id"]:k for k,v in project.composition_refs.items() if v["kind"] == "artwork"}
    patches = []
    for role, lines in geometry.items():
        source = guide_element(role, lines, bounds, root) if lines else None
        for art in existing[role]:
            patch = {"key":keys.get(art.id, prefix+"-"+art.id), "existing_id":art.id,
                     "net_guide":role, "enabled":enabled[role]}
            # Enabling an existing profile simply restores it. Only the cut
            # and fold guides exchange base edges when the design changes.
            if role != "tabs" and previous[role] != lines:
                patch["source"] = source["source"]
                old_frame = guide_element(role, previous[role], bounds, root)["placement"]["canvas_frame"]
                new_frame = source["placement"]["canvas_frame"]
                if new_frame != old_frame:
                    relative = express_within(old_frame, new_frame)
                    patch["placement"] = {"canvas_frame":project_into(
                        art.canvas_frame or rect_to_quad(0,0,1,1), relative)}
            patches.append(patch)
        if enabled[role] and not existing[role]:
            patches.append({**source, "key":prefix+"-"+role})
    return {"areas":[{"key":root, "existing_id":area.id, "net_template":name,
                      "net_glue_tabs":tabbed}], "elements":patches}


def prepare(project, req):
    prefix = "layout-" + uuid4().hex[:12]
    refs = {v["id"]:k for k,v in project.composition_refs.items() if v["kind"]=="area"}
    if req.net_area:
        area = project.areas.get(req.net_area)
        name = net_template(project,area)
        if not name:
            raise ValueError("Select a folding net.")
        return edit_guides(project, area, name, req, refs.get(area.id, prefix), prefix)
    if req.regions:
        selected = roots(project, req.regions)
        if len(selected)<2:
            raise ValueError("Group at least two independent regions.")
        frames = [project.areas.resolve_checked(a.id) for a in selected]
        l,t,r,b = bbox(frames)
        common = next((p for p in project.areas.ancestors(selected[0].id)
                       if all(p in project.areas.ancestors(a.id) for a in selected)),None)
        wrapper = {"key":prefix,"name":req.name or "Group","kind":"region","parent":common,
                   "quad":rect_to_quad(l,t,r-l,b-t)}
        children = [{"key":refs.get(a.id,prefix+"-"+a.id), "existing_id":a.id, "parent":prefix,
                     "quad":frame, "coupled":True} for a,frame in zip(selected,frames)]
        return {"areas":[wrapper,*children]}
    rows = []
    if req.template in NETS:
        for i, definition in enumerate(NETS[req.template]):
            face = definition["points"]
            points = [(x*req.edge_length_in,y*req.edge_length_in) for x,y in face]
            frame, uv = edge_frame(points,0)
            rows.append({"id":str(i+1),"name":f"Face {i+1}","parent":None,"quad":frame,"outline_uv":uv,"seams":definition["seams"]})
        name = req.template
    else:
        if not req.template or len(req.template)!=32 or any(c not in "0123456789abcdef" for c in req.template):
            raise ValueError("Unknown layout.")
        try:
            data = json.loads((library()/(req.template+".json")).read_text())
        except FileNotFoundError as exc:
            raise ValueError("Unknown layout.") from exc
        if data.get("bundle"):
            raise ValueError("Place this collection through the collections endpoint.")
        name,rows = data["name"],data["areas"]
    l,t,r,b = bbox([row["quad"] for row in rows])
    dx,dy = req.center[0]-(l+r)/2,req.center[1]-(t+b)/2
    wrapper = {"key":prefix,"kind":"region","name":name,"parent":req.parent,
               "quad":rect_to_quad(l+dx,t+dy,r-l,b-t)}
    if req.template in NETS:
        wrapper["net_template"] = req.template
        if req.glue_tabs:
            wrapper["net_glue_tabs"] = True
    # A saved group already has a root. Reuse it as the instance root, so a
    # save/insert/save cycle keeps the same Contents hierarchy.
    roots_in_layout = [row for row in rows if row["parent"] is None]
    single_root = roots_in_layout[0]["id"] if req.template not in NETS and len(roots_in_layout)==1 else None
    nodes=[] if single_root else [wrapper]
    for row in sorted(rows,key=lambda r:r["id"]!=single_root):
        node={"key":prefix+"-"+row["id"],"kind":"region","name":row["name"],
              "parent":prefix+"-"+row["parent"] if row["parent"] else prefix,
              "quad":[[x+dx,y+dy] for x,y in row["quad"]], "outline_uv":row["outline_uv"]}
        if row["id"]==single_root:
            node.update(key=prefix,name=name,parent=req.parent)
        elif row["parent"]==single_root:
            node["parent"]=prefix
        if row.get("net_template"):
            node["net_template"]=row["net_template"]
        if row.get("seams"):
            node["seams"]=row["seams"]
        if row.get("top_edge"):
            node["top_edge"]=row["top_edge"]
        nodes.append(node)
    elements = []
    if req.template in NETS:
        enabled = enabled_guides(req.guides, bool(req.glue_tabs))
        bounds = net_frame(req.template)
        for role, lines in guide_geometry(req.template, bool(req.glue_tabs)).items():
            if enabled[role]:
                elements.append(guide_element(role, lines, bounds, prefix))
    return {"areas":nodes,"elements":elements}
