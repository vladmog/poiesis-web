"""Project element references and bounded Python data flow, evaluated on a staged composition."""
import ast
from copy import deepcopy
from dataclasses import dataclass, replace
from hashlib import sha256
from math import cos, sin, radians, isfinite
from typing import Annotated

from pydantic import Field

from . import variables
from .areas import Corners, express_within, project_into, rect_to_quad, validate_quad


class Program(variables.Spec):
    enabled: bool = True
    python: str = Field(min_length=1, max_length=12288)
    captures: dict[variables.Name, Annotated[list[Annotated[list[str], Field(max_length=256)]], Field(max_length=256)]] = Field(default_factory=dict, max_length=128)


@dataclass(frozen=True)
class Element:
    key: str
    quad: tuple
    create: str = ""
    source: str = ""


@dataclass(frozen=True)
class XY:
    x: float
    y: float


@dataclass
class Tree:
    branches: dict


def pkey(name):
    return 'script-panel-' + sha256(name.encode()).hexdigest()[:20]


def finite(value):
    if type(value) not in (int, float) or not isfinite(value) or abs(value) > 1e8:
        raise ValueError("Expected a finite number within document range")
    return float(value)


def title(value):
    if not isinstance(value, str) or not 0 < len(value.strip()) <= 80:
        raise ValueError("Use a name of 1–80 characters")
    return value


def frame(project, key):
    if key in project.areas:
        return project.areas.resolve_checked(key)
    if key in project.artworks:
        art = project.artworks.get(key)
        if art.area:
            area = project.areas.resolve_checked(art.area)
            return project_into(area, art.canvas_frame) if art.canvas_frame else area
        if art.root_placed and art.canvas_frame:
            return art.canvas_frame
    for g in project.variables.get("groups", []):
        if g["id"] == key:
            return rect_to_quad(g["x"], g["y"], g["width"], g["height"])
    raise ValueError(f"Captured element {key} is missing or unplaced. Update the capture.")


def set_frame(project, key, quad):
    for point in quad:
        for value in point:
            finite(value)
    why = validate_quad(quad)
    if why:
        raise ValueError(why)
    if key in project.areas:
        area = project.areas.get(key)
        if area.relative:
            project.areas.set_uv(key, express_within(project.areas.resolve_checked(area.parent), quad))
        else:
            project.areas.set_corners(key, Corners.from_quad(quad))
    elif key in project.artworks:
        art = project.artworks.get(key)
        art.set_placement({"canvas_frame": express_within(project.areas.resolve_checked(art.area), quad) if art.area else quad})
    else:
        group = next(g for g in project.variables["groups"] if g["id"] == key)
        x, y = quad[0]
        w, h = quad[2][0]-x, quad[2][1]-y
        if w<=0 or h<=0 or abs(quad[1][1]-y)+abs(quad[3][0]-x)>1e-7:
            raise ValueError("Canvas parameter groups support translation and positive scaling")
        group.update(x=x,y=y,width=w,height=h)


def local_frame(project, key):
    if key in project.areas:
        a = project.areas.get(key)
        owner, q = (a.parent, a.uv) if a.relative else (None, project.areas.resolve_checked(key))
    elif key in project.artworks:
        a = project.artworks.get(key)
        owner, q = a.area, a.canvas_frame
    elif any(g["id"] == key for g in project.variables.get("groups", [])):
        owner, q = None, frame(project, key)
    else:
        return None
    return {"owner": owner, "quad": [list(p) for p in q] if q is not None else None}


def restore_frame(project, key, record):
    q = record["quad"]
    if key in project.artworks:
        project.artworks.get(key).set_placement({"canvas_frame": q})
    elif record["owner"]:
        project.areas.set_uv(key, tuple(map(tuple,q)))
    else:
        set_frame(project, key, q)


def flatten(tree):
    return Tree({(0,): [e for branch in tree.branches.values() for e in branch]})


def graft(tree):
    return Tree({(*p,i): [e] for p,branch in tree.branches.items() for i,e in enumerate(branch)})


def simplify(tree):
    paths = list(tree.branches)
    if not paths:
        return Tree({})
    # Remove constant columns shared by every path; preserve distinct branch identities.
    shared = {i for i in range(min(map(len, paths))) if len({p[i] for p in paths}) == 1}
    reduced = [tuple(x for i,x in enumerate(p) if i not in shared) or (0,) for p in paths]
    if len(set(reduced)) != len(paths):
        return tree
    return Tree(dict(zip(reduced, tree.branches.values())))


def merge(*trees):
    return Tree({(i,*p): list(branch) for i,t in enumerate(trees) for p,branch in t.branches.items()})


def transformed(tree, fn):
    return Tree({p: [replace(e,quad=tuple(fn(e.quad))) for e in branch] for p,branch in tree.branches.items()})


def translate(tree, x, y):
    x,y=finite(x),finite(y)
    return transformed(tree, lambda quad: [(a+x,b+y) for a,b in quad])


def around(tree, matrix):
    def convert(q):
        x,y=(sum(v)/4 for v in zip(*q))
        return [(x+matrix[0]*(a-x)+matrix[1]*(b-y), y+matrix[2]*(a-x)+matrix[3]*(b-y)) for a,b in q]
    return transformed(tree,convert)


def rotate(tree, degrees):
    t=radians(finite(degrees))
    return around(tree,(cos(t),-sin(t),sin(t),cos(t)))


def scale(tree, factor):
    s=finite(factor)
    if s<=0: raise ValueError("Scale must be positive")
    return around(tree,(s,0,0,s))


def copy_elements(tree, name):
    title(name)
    branches = {}
    for path, items in tree.branches.items():
        copies = []
        for index, item in enumerate(items):
            if item.create:
                raise ValueError("Copy a captured element before creating an output")
            slot = f"{name}/{item.key}/" + ".".join(map(str, (*path, index)))
            copies.append(Element(slot, item.quad, "copy", item.key))
        branches[path] = copies
    return Tree(branches)


def shape(kind,name,x,y,width,height):
    title(name)
    x,y,w,h=map(finite,(x,y,width,height))
    if w<=0 or h<=0:raise ValueError("Width and height must be positive")
    return Tree({(0,):[Element(name,rect_to_quad(x,y,w,h),kind)]})


def evaluate(project, spec, previous):
    if not spec.enabled:
        return {"spec":spec.model_dump(),"runtime":previous}, {}, [], []
    for key, record in previous.get("positions", {}).items():
        if local_frame(project, key) == record["result"]:
            restore_frame(project, key, record["base"])
    generated=dict(previous.get("generated",{}))
    controls=project.variables
    defs=controls.setdefault("definitions",[])
    controls.setdefault("bindings",[])
    groups=controls.setdefault("groups",[])
    panels={}
    panel_boxes={}
    dismissed=set(previous.get("dismissed_panels", []))
    outputs={}
    env={}
    functions={}
    budget=20000
    def charge(n=1):
        nonlocal budget
        budget-=n
        if budget<0:raise ValueError("Element script exceeded its work limit")
    bases={}
    for name,branches in spec.captures.items():
        tree={}
        for i,ids in enumerate(branches):
            charge(len(ids))
            items=[]
            for key in ids:
                q=frame(project,key)
                bases[key]=local_frame(project,key)
                items.append(Element(key,tuple(map(tuple,q))))
            tree[(i,)]=items
        env[name]=Tree(tree)
    def panel(name,x=0,y=0,width=4,height=3):
        title(name)
        if name in panels:raise ValueError("Declare each panel once")
        box=list(map(finite,(x,y,width,height)))
        if min(box[2:])<=0:raise ValueError("Panel width and height must be positive")
        group=next((g for g in groups if g["id"]==pkey(name)),None)
        if not group:
            group={"id":pkey(name),"name":name}
            if group["id"] not in dismissed:
                groups.append(group)
        if "x" not in group or previous.get("panel_boxes",{}).get(name)!=box:
            group.update(zip(("x","y","width","height"),box))
        group["script_owned"]=True
        group["inputs"]=[]
        panels[name]=group;panel_boxes[name]=box
        return name
    def input_value(name,initial,kind):
        ref=variables.InputRef(name=name)
        d=next((d for d in defs if d.get("scope") is None and d["name"]==name),None)
        if d is None:
            d={"scope":None,"name":name,"type":kind,"value":initial}
            defs.append(d)
        if d["type"]!=kind or d.get("python") is not None:raise ValueError(f"{name} needs an editable {kind} variable")
        return ref.model_dump(), d["value"]
    def slider(panel,name,default=0,low=0,high=100):
        lo,hi,v=map(finite,(low,high,default))
        if not lo<=v<=hi or lo>=hi:raise ValueError("Choose a slider default inside its range")
        ref,val=input_value(name,v,"number")
        panels[panel]["inputs"].append(dict(kind="slider",variable=ref,low=lo,high=hi))
        return val
    def text_input(panel,name,default=""):
        if not isinstance(default,str):raise ValueError("Text input default must be text")
        ref,val=input_value(name,default,"text")
        panels[panel]["inputs"].append(dict(kind="text",variable=ref))
        return val
    def xy_pad(panel,x_name,y_name,low=0,high=1):
        lo,hi=finite(low),finite(high)
        if lo>=hi or x_name==y_name:raise ValueError("An XY pad needs two names and an increasing range")
        xref,x=input_value(x_name,lo,"number");yref,y=input_value(y_name,lo,"number")
        panels[panel]["inputs"].append(dict(kind="xy",variable=xref,y=yref,low=lo,high=hi,y_low=lo,y_high=hi))
        return XY(x,y)
    def readout(panel,label,value):
        panels[panel]["inputs"].append(dict(kind="readout",label=title(label),value=variables.checked(value)))
        return value
    def output(tree):
        for e in flatten(tree).branches[(0,)]:
            k=(e.create,e.key)
            if k in outputs:raise ValueError(f"Element {e.key} has two output positions")
            outputs[k]=e
        return tree
    def read_var(name,scope=None):
        values,_=variables.resolve(project,controls)
        return values[(scope,name)]
    ops=dict(copy_elements=copy_elements,translate=translate,rotate=rotate,scale=scale,merge=merge,flatten=flatten,graft=graft,simplify=simplify,
             region=lambda *a,**kw:shape("region",*a,**kw),paper=lambda *a,**kw:shape("paper",*a,**kw),
             panel=panel,slider=slider,text_input=text_input,xy_pad=xy_pad,readout=readout,output=output,var=read_var)
    def expr(n,local,depth):
        charge()
        if depth>20:raise ValueError("Element function nesting is too deep")
        sub=lambda e:expr(e,local,depth+1)
        if isinstance(n,ast.Name):
            return local[n.id] if n.id in local else env[n.id]
        if isinstance(n,ast.Subscript) and isinstance(n.slice,ast.Constant) and n.slice.value in (0,1):
            pair=sub(n.value)
            if not isinstance(pair,XY):raise ValueError("Index an XY pair with 0 or 1")
            return pair.x if n.slice.value == 0 else pair.y
        if isinstance(n,ast.Call) and isinstance(n.func,ast.Name) and n.func.id in {*ops,*functions}:
            args=[sub(a) for a in n.args]
            if any(k.arg is None for k in n.keywords):raise ValueError("Expanded keyword arguments are unsupported")
            kw={k.arg:sub(k.value) for k in n.keywords};name=n.func.id
            for a in args:
                if isinstance(a,Tree):charge(sum(len(b)+len(p) for p,b in a.branches.items()))
            if name in ops:return ops[name](*args,**kw)
            f=functions[name];keys=[a.arg for a in f.args.args]
            if len(keys)!=len(args) or kw:raise ValueError(f"Use {len(keys)} positional arguments for {name}")
            return execute(f.body,dict(zip(keys,args)),depth+1,True)
        return variables.scalar(n,sub)
    def execute(stmts,local,depth,in_function=False):
        for stmt in stmts:
            try:
                if isinstance(stmt,ast.FunctionDef) and not in_function and not (stmt.decorator_list or stmt.args.defaults or stmt.args.vararg or stmt.args.kwarg or stmt.args.kwonlyargs or stmt.args.posonlyargs):
                    if stmt.name in ops:raise ValueError("Choose a distinct function name")
                    functions[stmt.name]=stmt
                elif isinstance(stmt,ast.Assign) and len(stmt.targets)==1 and isinstance(stmt.targets[0],ast.Name):
                    local[stmt.targets[0].id]=expr(stmt.value,local,depth)
                elif isinstance(stmt,ast.Expr):expr(stmt.value,local,depth)
                elif isinstance(stmt,ast.Return) and in_function:return expr(stmt.value,local,depth)
                else:raise ValueError("Use assignments, function definitions, calls or return")
            except (TypeError,KeyError,AttributeError,ValueError,ArithmeticError) as exc:
                raise ValueError(f"Line {stmt.lineno}: {exc}") from exc
    try:
        module=ast.parse(spec.python)
    except SyntaxError as exc:
        raise ValueError(f"Line {exc.lineno}: {exc.msg}") from exc
    if sum(1 for _ in ast.walk(module))>1000:raise ValueError("Element script is too long")
    execute(module.body,env,0)
    # Parents first: a child output is expressed in its parent's final coordinate frame.
    def depth(e):
        if e.key in project.areas:return len(project.areas.ancestors(e.key))
        return len(project.areas.areas)+1
    positions={}
    output_ids=[]
    for e in sorted(outputs.values(),key=depth):
        key=e.key
        if e.create:
            slot=e.create+"/"+key
            key=generated.get(slot)
            if e.create == "copy":
                if key not in project.areas and key not in project.artworks and not any(g["id"] == key for g in groups):
                    if e.source in project.areas or e.source in project.artworks:
                        from . import contents
                        if e.source in project.areas:
                            family = {a.id for a in project.areas.ordered() if a.id==e.source or e.source in project.areas.ancestors(a.id)}
                            charge(40*(len(family)+sum(a.area in family for a in project.artworks.ordered())))
                        else:
                            charge(40)
                        _, copied = contents.duplicate(project, [e.source] if e.source in project.areas else [],
                                                       [e.source] if e.source in project.artworks else [], staged_candidate=True)
                        key = (copied["areas"] or copied["artworks"])[0]
                    else:
                        group = deepcopy(next(g for g in groups if g["id"] == e.source))
                        key = "copy-" + sha256(slot.encode()).hexdigest()[:20]
                        group.update(id=key, name=group["name"]+" copy", script_owned=False)
                        groups.append(group)
                    generated[slot] = key
            elif key not in project.areas:
                area=project.areas.add_absolute(e.key,e.quad)
                area.kind=e.create;key=generated[slot]=area.id
        set_frame(project,key,e.quad)
        output_ids.append(key)
        if not e.create:positions[key]={"base":bases[key],"result":local_frame(project,key)}
    retired={pkey(name) for name in previous.get("panel_boxes",{}) if name not in panels}
    groups[:]=[g for g in groups if g["id"] not in retired]
    variables.apply(project)
    summary={name:[{"path":list(path),"count":len(items)} for path,items in tree.branches.items()] for name,tree in env.items() if isinstance(tree,Tree)}
    stages = []
    for stmt in module.body:
        if not isinstance(stmt, ast.Assign) or not isinstance(stmt.targets[0], ast.Name):
            continue
        dest = stmt.targets[0].id
        if dest not in summary:
            continue
        refs = list(dict.fromkeys(n.id for n in ast.walk(stmt.value) if isinstance(n, ast.Name) and n.id in env))
        def operations(n):
            if not isinstance(n, ast.Call) or not isinstance(n.func, ast.Name):
                return []
            return [name for a in n.args for name in operations(a)] + [n.func.id]
        stages.append(dict(inputs=refs, calls=operations(stmt.value), output=dest, line=stmt.lineno))
    runtime={"positions":positions,"generated":generated,"panel_boxes":panel_boxes}
    remaining = dismissed.intersection(pkey(name) for name in panels)
    if remaining:
        runtime["dismissed_panels"] = sorted(remaining)
    return {"spec":spec.model_dump(),"runtime":runtime},summary,output_ids,stages
