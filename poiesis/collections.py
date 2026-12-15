"""Portable selections. A catalog entry points at one immutable source snapshot."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
from uuid import uuid4

from . import contents, generators, layouts, planning
from .areas import Area, Corners, express_within, project_into, rect_to_quad
from .artwork import Artwork
from .geometry import bbox
from .photo_source import asset_path


def entry(key):
    if not re.fullmatch(r"[0-9a-f]{32}", key):
        raise ValueError("Unknown collection.")
    path = layouts.library() / (key + ".json")
    if not path.is_file():
        raise ValueError("This collection was deleted.")
    return path, json.loads(path.read_text())


def publish(path, data):
    temp = path.with_suffix("." + uuid4().hex + ".tmp")
    try:
        temp.write_text(json.dumps(data, allow_nan=False))
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def remove(key):
    path, data = entry(key)
    path.unlink()
    discard_sources(data)


def discard_sources(data):
    if data.get("bundle"):
        shutil.rmtree(layouts.library() / data["bundle"], ignore_errors=True)


def rename(key, name):
    path, data = entry(key)
    publish(path, {**data, "name": name})


def archive_program(project, gid, bundle, programs):
    if gid in programs:
        return programs[gid]
    program = generators.get(gid, project.path)
    # Keep project-local helper modules and packages alongside the program.
    files = {}
    for directory in dict.fromkeys((generators.shared_dir(), program.path.parent)):
        for dirname, source in (("generators", directory), ("data", directory.parent / "data")):
            for file in sorted(source.rglob("*")):
                rel = file.relative_to(source)
                if (file.is_file() and not any(part.startswith(".") or part=="__pycache__" for part in rel.parts)
                        and file.resolve().is_relative_to(source.resolve())):
                    files[Path(dirname)/rel] = file
    digest = sha256(program.path.stem.encode())
    for rel, file in sorted(files.items()):
        digest.update(str(rel).encode() + b'\0' + sha256(file.read_bytes()).digest())
    stamp = digest.hexdigest()
    dest = bundle / "programs" / stamp
    if not dest.exists():
        for rel, file in files.items():
            (dest / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, dest / rel)
    (dest/"entries").mkdir(exist_ok=True)
    (dest/"entries"/(program.path.stem+".id")).touch()
    programs[gid] = f"collection_{stamp}_{program.path.stem}"
    return programs[gid]


def capture(project, name, areas, artworks, key=None):
    _, area_ids, art_ids, _ = contents._selection(project, areas, artworks)
    shelf = layouts.library()
    shelf.mkdir(exist_ok=True)
    key = key or uuid4().hex
    path = shelf / (key + ".json")
    old = entry(key)[1] if path.exists() else {}
    bundle = shelf / (key + "-" + uuid4().hex)
    bundle.mkdir()
    rows, drawings, frames, programs = [], [], [], {}
    try:
        for a in project.areas.ordered():
            if a.id in area_ids:
                quad = project.areas.resolve_checked(a.id)
                frames.append(a.boundary(quad))
                if a.background and "asset" in a.background:
                    source=asset_path(project.path,a.background["asset"])
                    (bundle/"assets").mkdir(exist_ok=True)
                    shutil.copyfile(source,bundle/"assets"/source.name)
                rows.append({**a.to_dict(), "quad":quad, "parent":a.parent if a.parent in area_ids else None,
                             "net_template":layouts.net_template(project,a)})
        for aid in art_ids:
            art = deepcopy(project.artworks.get(aid))
            owner = project.areas.areas.get(art.area)
            quad = project.areas.resolve_checked(owner.id) if owner else rect_to_quad(0, 0, *(max(.01,n) for n in art.frame_size))
            if art.root_placed and not owner:
                quad = rect_to_quad(0,0,1,1)
            result = planning.place_artwork(art,quad,project.path,owner.outline_uv if owner else (),owner.seams if owner else ())
            frames.append(planning.effect_frame(art,result,quad))
            row = art.to_dict()
            if art.area not in area_ids:
                row.update(area=None, world_frame=project_into(quad,art.canvas_frame) if art.canvas_frame else quad,
                           reference=art.reference or {"quad":quad,"outline":owner.outline_uv if owner else [],"seams":owner.seams if owner else []})
            for member in row["members"]:
                if member.get("asset"):
                    source = asset_path(project.path,member["asset"])
                    dest = bundle / "assets" / source.name
                    dest.parent.mkdir(exist_ok=True)
                    if not dest.exists():
                        shutil.copyfile(source,dest)
                if member.get("generator"):
                    member["generator"] = archive_program(project,member["generator"],bundle,programs)
            drawings.append(row)
        data = {"name":name,"bundle":bundle.name,"areas":rows,"drawings":drawings,"bounds":bbox(frames)}
        publish(path,data)
    except Exception:
        shutil.rmtree(bundle,ignore_errors=True)
        raise
    discard_sources(old)
    return {"id":key,"name":name}


def insert(live, key, center, parent=None):
    _, data = entry(key)
    project = deepcopy(live)
    if parent:
        project.areas.resolve_checked(parent)
    rows = data["areas"]
    l,t,r,b = data.get("bounds") or bbox([a["quad"] for a in rows])
    dx,dy = center[0]-(l+r)/2, center[1]-(t+b)/2
    def moved(quad):
        return tuple((x+dx,y+dy) for x,y in quad)

    bundle = layouts.library() / data["bundle"] if data.get("bundle") else None
    ids, added, standalone = {}, [], []
    for row in rows:
        a = Area.from_dict({**row,"kind":row.get("kind","region")})
        if a.background and "asset" in a.background:
            dest=asset_path(project.path,a.background["asset"])
            dest.parent.mkdir(exist_ok=True)
            if not dest.exists():
                shutil.copyfile(bundle/"assets"/dest.name,dest)
        q = moved(row["quad"])
        a.id = project.areas._new_id()
        a.name = project.areas._unique_name(a.name)
        a.order = project.areas.next_order()
        a.parent = ids[row["parent"]] if row["parent"] else (parent if a.kind=="region" else None)
        a.corners = Corners.from_quad(q)
        a.uv = express_within(project.areas.resolve_checked(a.parent),q) if a.relative else None
        a.last_region_assignment = 0
        project.areas.areas[a.id] = a
        project.areas.record_region_assignment(a)
        ids[row["id"]] = a.id
        if not row["parent"]:
            added.append(a.id)

    created_files = []
    try:
        for row in data.get("drawings",[]):
            art = Artwork.from_dict(row)
            art.id = project.artworks._new_id()
            art.order = 1+max((a.order for a in project.artworks.items.values()), default=-1)
            art.name = project.artworks._unique_name(art.name)
            if art.root_placed and not row["area"] and not parent:
                art.area=None
                art.canvas_frame=moved(row["world_frame"])
                standalone.append(art.id)
            elif row["area"]:
                art.area = ids[row["area"]]
            else:
                q = moved(row["world_frame"])
                art.root_placed = False
                art.area = parent or live.areas.containing_area(q) or next((a.id for a in live.areas.ordered() if a.kind=="paper" and live.areas.try_resolve(a.id)[0]),None)
                if not art.area:
                    # A drawing needs a physical reference even on a completely empty canvas.
                    ref = project.areas.add_absolute(art.name+" frame",q)
                    ref.kind = "region"
                    art.area = ref.id
                art.canvas_frame = express_within(project.areas.resolve_checked(art.area),q)
                art.reference = row["reference"]
                standalone.append(art.id)
            members,art.members = art.members,[]
            project.artworks.items[art.id] = art
            for member in members:
                member.id = project.artworks._new_member_id()
                if member.asset:
                    source = bundle / "assets" / Path(member.asset).name
                    member.asset = "collection-"+uuid4().hex+source.suffix
                    dest = asset_path(project.path,member.asset)
                    dest.parent.mkdir(exist_ok=True)
                    created_files.append(dest)
                    shutil.copyfile(source,dest)
                if member.generator:
                    stamp = member.generator.split("_",2)[1]
                    dest = project.path/"generators"/".collections"/stamp
                    if not dest.exists():
                        created_files.append(dest)
                        shutil.copytree(bundle/"programs"/stamp,dest)
                art.members.append(member)
        # Only reload the new sources; keep caches for drawings already on the canvas.
        previous = project.artworks.items
        project.artworks.items = {k:v for k,v in previous.items() if k not in live.artworks.items}
        problems = project.load_geometry()
        project.artworks.items = previous
        if problems:
            raise ValueError("; ".join(problems))
        project.save()
    except Exception:
        for item in reversed(created_files):
            if item.is_dir(): shutil.rmtree(item,ignore_errors=True)
            else: item.unlink(missing_ok=True)
        raise
    return project, {"areas":added,"artworks":standalone}
