"""Generators: small Python programs that draw.

A generator is a `.py` file the user writes, holding a `generate(p, ctx)` that
returns polylines. It is the third way geometry gets into a project, after an
imported SVG and laid-out text, and like those two it produces the one thing the
rest of the app understands: a list of polylines in source inches, y down.

What a generator file declares:

    NAME        human label            (default: the filename, title-cased)
    DESCRIPTION one line               (default: the module docstring's first line)
    SPACE       "area-local"|"fitted"  (default: "fitted")
    PARAMS      a list of plain dicts  (default: none - a generator with no knobs)
    generate(p, ctx) -> [[(x, y), ...], ...]        the only required name

A parameter may declare ``visible_when = {"kind": "scale"}`` to show its
control only when another parameter matches. Multiple conditions are combined
with AND; hidden values remain available to the generator and are saved.

The two spaces differ in what the generator is drawing into:

    fitted      a 1x1 unit square. Output is placed by the ordinary fit,
                alignment, margin and rotation controls, exactly like an
                imported SVG. It knows nothing about its area, which is what
                lets it be a pure function of its parameters.

    area-local  the drawing area's own inches, (0,0) to (ctx.width, ctx.height),
                landing edge to edge on the area's four corners, skew included.
                Placement has nothing left to choose. Because the shape is an
                input, this one is re-run when the area moves.

Generators import nothing from this package on purpose: a generator file is an
ordinary script you can run and debug on its own.

Determinism matters more here than it looks. Generated geometry is never saved -
it is re-derived every time the project is opened, exactly as an SVG is re-parsed
from its asset - so a generator that called `random.random()` would quietly draw
something different each time. `ctx.rng` is seeded from a parameter, which makes
the randomness a thing the user chose rather than a thing that happened.

State lives in a module-level cache rather than on the application, because
`Project.load` re-derives geometry with no `App` anywhere in reach.
"""
from __future__ import annotations

import math
import os
import random
import re
import sys
import threading
import traceback
import types
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

from .artwork import AREA_LOCAL, FITTED, SPACES, ArtworkError
from . import path_cache
from .geometry import Point, Polyline, Quad

ROOT = Path(__file__).resolve().parent.parent

# Read through the accessor at call time, never captured, so tests can point it
# somewhere disposable - the same rule `store.PROJECTS_DIR` follows.
SHARED_DIR = ROOT / "generators"

GEN_SUFFIX = ".py"

# A generator is named by its file, so the name has to be a sane stem.
ID_RE = re.compile(r"^[a-z][a-z0-9_]*$")

PARAM_TYPES = ("float", "int", "bool", "choice", "string", "seed")

# What an area-local generator draws against before it has an area to draw into.
# Matches the size a new top-level area is offered at.
PLACEHOLDER_SIZE = (4.0, 3.0)

# A runaway loop should be a message, not a hung app.
MAX_POINTS = 2_000_000


class GeneratorError(ArtworkError):
    """A generator could not be loaded, run, or believed.

    An `ArtworkError` so that `routes._common.guard`, `Project.load_geometry` and
    the planner all already do the right thing with it.
    """


# --- what a generator is handed ---------------------------------------------


class Params(dict):
    """The parameter values, readable as `p.count` or `p["count"]`.

    Every key the schema declares is always present, coerced and clamped, so a
    generator never has to write `p.get("count", 12)`.
    """

    def __getattr__(self, name: str):
        try:
            return self[name]
        except KeyError:
            declared = ", ".join(sorted(self)) or "none"
            raise AttributeError(
                f"no parameter called {name!r} - the ones declared are: "
                f"{declared}") from None


@dataclass(frozen=True)
class Context:
    """The area a generator is drawing into.

    `corners` is the rectangle you draw against: always axis-aligned, always
    starting at the origin. `quad` is where that rectangle actually lands on the
    paper, in machine inches, skew and all. Read `quad` to react to how the paper
    sits; do not draw in it, because what you return is mapped through it.
    """

    space: str
    width: float
    height: float
    corners: Tuple[Point, ...]
    quad: Optional[Quad] = None
    area_name: Optional[str] = None
    placed: bool = False
    rng: random.Random = field(default_factory=random.Random, repr=False)

    boundary_uv: tuple = ()
    seams: tuple = ()

    @property
    def boundary(self):
        return tuple((u*self.width,v*self.height) for u,v in self.boundary_uv) or self.corners

    def interior_point(self, u, v):
        from .region_shapes import interior_point
        return interior_point(self.boundary, u, v)

    def edge_point(self, edge, fraction):
        points = self.boundary
        a,b = points[edge],points[(edge+1)%len(points)]
        return tuple(x+(y-x)*fraction for x,y in zip(a,b))

    def seam_point(self, seam, fraction):
        index = next((i for i,s in enumerate(self.seams) if abs(s)==seam), None)
        if index is None:
            raise ValueError("This face does not have that seam.")
        return self.edge_point(index, 1-fraction if self.seams[index]<0 else fraction)

    @property
    def size(self) -> Tuple[float, float]:
        return (self.width, self.height)


def _context(space: str, quad: Optional[Quad], area_name: Optional[str],
             seed: int, boundary_uv=(), seams=()) -> Context:
    """Build what `generate` is handed, given where the artwork actually sits."""
    from .geometry import quad_mean_extent

    rng = random.Random(seed)
    if space == FITTED:
        # A fitted generator draws in a unit square and is placed afterwards. It
        # is told nothing about its area on purpose: that is what makes its
        # output depend on its parameters alone, and so never need re-running.
        return Context(space=FITTED, width=1.0, height=1.0,
                       corners=((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)),
                       rng=rng)
    placed = quad is not None
    if placed:
        w, h = quad_mean_extent(quad)          # type: ignore[arg-type]
    else:
        w, h = PLACEHOLDER_SIZE
    return Context(
        space=AREA_LOCAL, width=w, height=h,
        corners=((0.0, 0.0), (w, 0.0), (w, h), (0.0, h)),
        quad=tuple(quad) if quad else None,    # type: ignore[arg-type]
        area_name=area_name, placed=placed, rng=rng, boundary_uv=tuple(tuple(p) for p in boundary_uv), seams=tuple(seams))


# --- the parameter schema ---------------------------------------------------


def _label_for(key: str) -> str:
    return key.replace("_", " ").strip().capitalize()


def _normalise_choices(raw, key: str) -> List[List]:
    """`[[value, label], ...]`, accepting a bare `[value, ...]` as shorthand."""
    out: List[List] = []
    for c in raw:
        if isinstance(c, (list, tuple)):
            if len(c) != 2:
                raise GeneratorError(
                    f"parameter {key!r}: a choice is either a value or a "
                    "[value, label] pair")
            out.append([str(c[0]), str(c[1])])
        else:
            out.append([str(c), str(c)])
    if not out:
        raise GeneratorError(f"parameter {key!r} is a choice with no choices")
    return out


def normalise_params(raw) -> List[Dict]:
    """Check a generator's PARAMS and fill in everything it left out.

    Raised errors are load-time errors: they name the generator's own file, and
    leave the generator listed-but-unusable rather than taking the app down.
    """
    if raw is None:
        return []
    if isinstance(raw, dict) or not isinstance(raw, (list, tuple)):
        raise GeneratorError("PARAMS must be a list of dicts")
    out: List[Dict] = []
    seen = set()
    for i, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise GeneratorError(f"PARAMS[{i}] is not a dict")
        key = str(entry.get("key") or "")
        if not ID_RE.match(key):
            raise GeneratorError(
                f"PARAMS[{i}] has no usable 'key' - it must start with a letter "
                "and hold only lowercase letters, digits and underscores")
        if key in seen:
            raise GeneratorError(f"two parameters are both called {key!r}")
        seen.add(key)
        ptype = str(entry.get("type") or "")
        if ptype not in PARAM_TYPES:
            raise GeneratorError(
                f"parameter {key!r} has type {ptype!r}; it must be one of "
                + ", ".join(PARAM_TYPES))
        if "default" not in entry:
            raise GeneratorError(
                f"parameter {key!r} needs a 'default' - it is what the app "
                "draws with before you have touched anything")
        p: Dict = {
            "key": key,
            "type": ptype,
            "label": str(entry.get("label") or _label_for(key)),
            "hint": str(entry["hint"]) if entry.get("hint") else None,
        }
        if ptype == "choice":
            p["choices"] = _normalise_choices(entry.get("choices") or (), key)
            values = [c[0] for c in p["choices"]]
            p["default"] = str(entry["default"])
            if p["default"] not in values:
                raise GeneratorError(
                    f"parameter {key!r} defaults to {p['default']!r}, which is "
                    "not one of its choices")
        elif ptype == "bool":
            p["default"] = bool(entry["default"])
        elif ptype == "string":
            p["default"] = str(entry["default"])
            p["multiline"] = bool(entry.get("multiline"))
        else:                                   # float, int, seed
            lo = entry.get("min")
            hi = entry.get("max")
            p["min"] = None if lo is None else float(lo)
            p["max"] = None if hi is None else float(hi)
            if p["min"] is not None and p["max"] is not None and p["min"] > p["max"]:
                raise GeneratorError(
                    f"parameter {key!r} has a min above its max")
            try:
                p["default"] = float(entry["default"])
            except (TypeError, ValueError):
                raise GeneratorError(
                    f"parameter {key!r} has a default that is not a number")
            if ptype in ("int", "seed"):
                p["default"] = int(round(p["default"]))
            step = entry.get("step")
            p["step"] = (float(step) if step is not None
                         else (1 if ptype in ("int", "seed") else None))
            # A bounded float is something you want to drag, not type.
            p["slider"] = (ptype == "float" and p["min"] is not None
                           and p["max"] is not None)
        out.append(p)
    # Conditions are presentation only: hidden controls retain their values
    # and still reach generate(). Validate after collecting the whole schema,
    # so a dependency may be declared later in PARAMS.
    by_key = {p["key"]: p for p in out}
    for entry, p in zip(raw, out):
        condition = entry.get("visible_when")
        if condition is None:
            continue
        if not isinstance(condition, dict) or not condition:
            raise GeneratorError(
                f"parameter {p['key']!r}: visible_when must be a nonempty dict")
        clean = {}
        for key, expected in condition.items():
            dependency = by_key.get(key) if isinstance(key, str) else None
            if dependency is None or key == p["key"]:
                raise GeneratorError(
                    f"parameter {p['key']!r}: visible_when must refer to another "
                    f"declared parameter, not {key!r}")
            kind = dependency["type"]
            if kind == "choice":
                valid = isinstance(expected, (str, int, float)) and not isinstance(expected, bool)
                expected = str(expected)
                valid = valid and expected in [c[0] for c in dependency["choices"]]
            elif kind == "bool":
                valid = isinstance(expected, bool)
            elif kind == "string":
                valid = isinstance(expected, str)
            else:
                valid = (isinstance(expected, (int, float))
                         and not isinstance(expected, bool) and math.isfinite(expected))
                if valid and kind in ("int", "seed"):
                    valid = int(expected) == expected
                if valid:
                    lo, hi = dependency["min"], dependency["max"]
                    valid = ((lo is None or expected >= lo)
                             and (hi is None or expected <= hi))
            if not valid:
                raise GeneratorError(
                    f"parameter {p['key']!r}: visible_when value {expected!r} "
                    f"is not valid for {key!r}")
            clean[key] = expected
        p["visible_when"] = clean

    checked = set()

    def check_dependencies(key, visiting):
        if key in visiting:
            raise GeneratorError(f"parameter {key!r}: visible_when has a circular dependency")
        if key in checked:
            return
        for dependency in by_key[key].get("visible_when", {}):
            check_dependencies(dependency, visiting | {key})
        checked.add(key)

    for key in by_key:
        check_dependencies(key, set())
    return out


def _clamp(v: float, lo: Optional[float], hi: Optional[float]) -> float:
    if lo is not None:
        v = max(lo, v)
    if hi is not None:
        v = min(hi, v)
    return v


def coerce(schema: Sequence[Dict], values: Optional[Dict]) -> Tuple[Params, List[str]]:
    """Fit whatever was saved to whatever the file now declares.

    A generator's `.py` is edited between runs, so the stored values and the
    schema drift apart. Anything unreadable falls back to the default and
    anything the schema no longer mentions is dropped; both are reported so the
    UI can say what it did rather than quietly changing the drawing.
    """
    given = dict(values or {})
    out = Params()
    reset: List[str] = []
    for p in schema:
        key, ptype, default = p["key"], p["type"], p["default"]
        if key not in given:
            out[key] = default
            continue
        raw = given.pop(key)
        try:
            if ptype == "bool":
                out[key] = (raw.strip().lower() in ("1", "true", "yes", "on")
                            if isinstance(raw, str) else bool(raw))
            elif ptype == "string":
                out[key] = str(raw)
            elif ptype == "choice":
                v = str(raw)
                if v not in [c[0] for c in p["choices"]]:
                    raise ValueError(v)
                out[key] = v
            else:
                v = float(raw)
                if not math.isfinite(v):
                    raise ValueError(v)
                v = _clamp(v, p.get("min"), p.get("max"))
                out[key] = int(round(v)) if ptype in ("int", "seed") else v
        except (TypeError, ValueError):
            out[key] = default
            reset.append(key)
    # Whatever is left in `given` is a parameter the file no longer declares.
    reset.extend(sorted(given))
    return out, reset


def _seed_from(schema: Sequence[Dict], params: Params) -> int:
    for p in schema:
        if p["type"] == "seed":
            return int(params.get(p["key"], 0))
    return 0


# --- what a generator hands back --------------------------------------------


def _normalise_output(result, gid: str) -> List[Polyline]:
    """Believe a generator's return value only after checking it.

    The messages name where in the output the problem is, because a generator
    that returns 400 polylines and one bad point is otherwise very hard to
    debug from the outside.
    """
    if isinstance(result, (str, bytes)):
        raise GeneratorError(
            f"{gid} returned {type(result).__name__}; expected a list of polylines")
    try:
        iter(result)
    except TypeError:
        raise GeneratorError(
            f"{gid} returned {type(result).__name__}; expected a list of polylines")
    out: List[Polyline] = []
    total = 0
    for i, pl in enumerate(result):
        if isinstance(pl, (str, bytes)):
            raise GeneratorError(f"{gid}: polyline {i} is not a list of points")
        try:
            points = list(pl)
        except TypeError:
            raise GeneratorError(f"{gid}: polyline {i} is not a list of points")
        line: Polyline = []
        for j, pt in enumerate(points):
            if isinstance(pt, (str, bytes)):
                raise GeneratorError(
                    f"{gid}: polyline {i}, point {j} is not two numbers")
            try:
                x, y = pt                        # type: ignore[misc]
                fx, fy = float(x), float(y)
            except (TypeError, ValueError):
                raise GeneratorError(
                    f"{gid}: polyline {i}, point {j} is not two numbers")
            if not (math.isfinite(fx) and math.isfinite(fy)):
                raise GeneratorError(
                    f"{gid}: polyline {i}, point {j} is not a finite number")
            line.append((fx, fy))
        total += len(line)
        if total > MAX_POINTS:
            raise GeneratorError(
                f"{gid} produced more than {MAX_POINTS // 1000}k points; "
                "more than this app will draw")
        if len(line) >= 2:
            out.append(line)
    if not out:
        raise GeneratorError(f"{gid} produced no strokes to plot")
    return out


# --- loading a file ---------------------------------------------------------

_IMPORT_LOCK = threading.RLock()
_HELPER_ROOTS = {ROOT / "generators"}
_HELPER_NAMES = set()


def _module_source(module):
    source = getattr(module, "__file__", None)
    if source:
        return Path(source).resolve()
    paths = getattr(module, "__path__", ())
    return Path(next(iter(paths))).resolve() if paths else None


@contextmanager
def _helper_imports(path: Path):
    """A project may override helpers, or use its shared entry's dependencies.

    Python's import state is process-wide. Keep changes scoped to one generator
    call and evict only cached helper names from known generator directories
    when switching their source; unrelated application modules stay untouched.
    """
    with _IMPORT_LOCK:
        directories = list(dict.fromkeys((path.parent.resolve(), shared_dir().resolve())))
        _HELPER_ROOTS.update(directories)
        expected = {}
        for directory in directories:
            try:
                entries = directory.iterdir()
                for entry in entries:
                    if entry.suffix == ".py" and entry.stem.isidentifier():
                        expected.setdefault(entry.stem, entry)
                    elif entry.is_dir() and entry.name.isidentifier() and entry.name != "__pycache__":
                        init = entry / "__init__.py"
                        expected.setdefault(entry.name, init if init.is_file() else entry)
            except OSError:
                continue
        for name in _HELPER_NAMES | expected.keys():
            origin = _module_source(sys.modules.get(name))
            if origin is None or not any(origin.is_relative_to(root) for root in _HELPER_ROOTS):
                continue
            if origin != expected.get(name):
                for key in list(sys.modules):
                    if key == name or key.startswith(name + "."):
                        del sys.modules[key]
        previous = sys.path[:]
        sys.path[:] = [str(directory) for directory in directories] + [
            value for value in previous if value not in {str(d) for d in directories}]
        try:
            yield
        finally:
            _HELPER_NAMES.update(expected)
            sys.path[:] = previous


def describe_failure(exc: BaseException, path: Path) -> str:
    """Say what went wrong, in the user's own file.

    A traceback through importlib is noise; the line of the generator that blew
    up is the whole answer. Report the innermost frame that is still inside the
    generator's own file, and fall back to the bare exception if none is.
    """
    if isinstance(exc, SyntaxError) and exc.lineno:
        return f"{path.name} line {exc.lineno}: {exc.msg}"
    where = ""
    try:
        frames = [f for f in traceback.extract_tb(exc.__traceback__)
                  if f.filename == str(path)]
        if frames:
            where = f"{path.name} line {frames[-1].lineno}: "
    except Exception:                                        # noqa: BLE001
        pass
    return where + "".join(
        traceback.format_exception_only(type(exc), exc)).strip()


@dataclass
class Loaded:
    """One generator file, as far as it could be read."""

    id: str
    path: Path
    scope: str                          # "project" | "shared"
    name: str = ""
    description: Optional[str] = None
    space: str = FITTED
    params: List[Dict] = field(default_factory=list)
    ok: bool = True
    error: Optional[str] = None
    stamp: str = ""                     # changes whenever the file behind it does
    cacheable: bool = True
    fn = None                           # the module's generate, when ok

    def info(self) -> Dict:
        return {
            "id": self.id, "name": self.name, "scope": self.scope,
            "space": self.space, "description": self.description,
            "params": self.params, "ok": self.ok, "error": self.error,
            "path": str(self.path),
        }


def _exec(path: Path, gid: str):
    """Compile and run a generator file, and hand back its module.

    The source is read and compiled here rather than imported, for two reasons
    that both matter to a file the user is editing:

    Python's bytecode cache decides a `.pyc` is still good from the source's
    mtime *in whole seconds* and its size. Two edits inside one second that
    happen to leave the file the same length would run the stale one - rare, but
    the whole point of this feature is a tight edit-and-look loop, which is
    exactly when it would bite. Compiling every time cannot go stale.

    It also leaves no `__pycache__` behind in the user's generators folder.

    The module is not registered in `sys.modules`, so a fresh object every time
    means no stale state; the cost is that a generator cannot be imported by
    name, which only bites the exotic case of a dataclass under postponed
    annotations.
    """
    try:
        src = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise GeneratorError(f"{path.name} could not be read: {exc}")
    # str(path) as the filename is what puts the user's own file in the
    # traceback, which is what `describe_failure` reads back out.
    code = compile(src, str(path), "exec")
    mod = types.ModuleType(f"poiesis_gen_{gid}")
    mod.__file__ = str(path)
    with _helper_imports(path):
        exec(code, mod.__dict__)
    return mod


def _load(path: Path, gid: str, scope: str) -> Loaded:
    """Read one file. A failure is recorded on the record, never raised.

    One broken generator must not hide the others, and the user needs to see the
    broken one listed in order to find out why it is broken.
    """
    rec = Loaded(id=gid, path=path, scope=scope, name=gid.replace("_", " ").capitalize())
    try:
        mod = _exec(path, gid)
        fn = getattr(mod, "generate", None)
        if not callable(fn):
            raise GeneratorError(
                f"{path.name} has no generate(p, ctx) function")
        space = str(getattr(mod, "SPACE", FITTED) or FITTED)
        if space not in SPACES:
            raise GeneratorError(
                f"SPACE is {space!r}; it must be one of " + ", ".join(SPACES))
        doc = (mod.__doc__ or "").strip().splitlines()
        rec.name = str(getattr(mod, "NAME", "") or rec.name)
        rec.description = str(getattr(mod, "DESCRIPTION", "") or (doc[0] if doc else "")) or None
        rec.space = space
        rec.params = normalise_params(getattr(mod, "PARAMS", None))
        rec.cacheable = getattr(mod, "CACHEABLE", True)
        rec.fn = fn
    except BaseException as exc:                             # noqa: BLE001
        # BaseException: a generator's module body is arbitrary code, and a
        # SystemExit from one is still just a broken generator.
        rec.ok = False
        rec.error = (str(exc) if isinstance(exc, GeneratorError)
                     else describe_failure(exc, path))
        rec.fn = None
    return rec


# --- the library ------------------------------------------------------------

# path -> (mtime_ns, size, Loaded). Saving the file is the gesture that means
# "use this now", so a stat on every access is what keeps the app honest.
_CACHE: Dict[Path, Tuple[int, int, Loaded]] = {}


def shared_dir() -> Path:
    return Path(SHARED_DIR)


def project_dir(project_path) -> Optional[Path]:
    return Path(project_path) / "generators" if project_path else None


def reload() -> None:
    """Forget everything loaded, so the next read re-runs every file."""
    _CACHE.clear()


def _load_cached(path: Path, gid: str, scope: str) -> Loaded:
    try:
        st = os.stat(path)
    except OSError as exc:
        raise GeneratorError(f"{path.name} could not be read: {exc}")
    stamp = (st.st_mtime_ns, st.st_size)
    hit = _CACHE.get(path)
    if hit and (hit[0], hit[1]) == stamp and hit[2].scope == scope:
        return hit[2]
    rec = _load(path, gid, scope)
    # The path is part of it, so a project copy appearing over a shared one
    # reads as a change too - which it is, to anything drawn from that name.
    rec.stamp = f"{path}:{stamp[0]}:{stamp[1]}"
    _CACHE[path] = (stamp[0], stamp[1], rec)
    return rec


def _scan(dirpath: Optional[Path], scope: str) -> Dict[str, Loaded]:
    out: Dict[str, Loaded] = {}
    if not dirpath:
        return out
    try:
        entries = sorted(Path(dirpath).iterdir())
    except OSError:
        return out                      # no directory yet is not an error
    for p in entries:
        if p.suffix != GEN_SUFFIX or p.name.startswith("_") or not p.is_file():
            continue
        if not ID_RE.match(p.stem):
            continue                    # not nameable, so not addressable
        out[p.stem] = _load_cached(p, p.stem, scope)
    return out


def library(project_path=None) -> Dict:
    """Every generator in reach, project copies shadowing shared ones.

    A project's own copy wins outright, which is what makes copying one into a
    project mean "this project uses mine now" without rewriting a single saved
    reference.
    """
    shared = _scan(shared_dir(), "shared")
    local = _scan(project_dir(project_path), "project")
    rows: List[Dict] = []
    for gid, rec in sorted(local.items()):
        row = rec.info()
        row["shadows"] = gid in shared
        row["shadowed"] = False
        rows.append(row)
    for gid, rec in sorted(shared.items()):
        row = rec.info()
        row["shadows"] = False
        row["shadowed"] = gid in local
        rows.append(row)
    pdir = project_dir(project_path)
    if pdir:
        for path in sorted((pdir/".collections").glob("*/entries/*.id")):
            rec = get("collection_"+path.parent.parent.name+"_"+path.stem,project_path)
            rows.append({**rec.info(),"shadows":False,"shadowed":False})
    return {
        "generators": rows,
        "shared_dir": str(shared_dir()),
        "project_dir": str(pdir) if pdir else None,
    }


def get(gid: str, project_path=None) -> Loaded:
    """The generator that id means here, project copy first."""
    gid = str(gid or "")
    if not ID_RE.match(gid):
        raise GeneratorError(f"{gid!r} is not a generator name")
    bundled = re.fullmatch(r"collection_([a-f0-9]{64})_([a-z][a-z0-9_]*)", gid)
    if project_path and bundled:
        path = project_dir(project_path) / ".collections" / bundled[1] / "generators" / (bundled[2] + GEN_SUFFIX)
        if path.is_file():
            return _load_cached(path, gid, "project")
    for dirpath, scope in ((project_dir(project_path), "project"),
                           (shared_dir(), "shared")):
        if not dirpath:
            continue
        path = Path(dirpath) / f"{gid}{GEN_SUFFIX}"
        if path.is_file():
            return _load_cached(path.resolve(), gid, scope)
    raise GeneratorError(f"there is no generator called {gid!r}")


def stamp(gid: str, project_path=None) -> Optional[str]:
    """What `gid` currently resolves to, as a value that changes when it does.

    Cheap - one `stat` behind the cache - so the planner can ask on every pass
    whether the file a drawing came from has been edited since.
    """
    try:
        return get(gid, project_path).stamp
    except GeneratorError:
        return None


def exists(gid: str, project_path=None) -> bool:
    try:
        get(gid, project_path)
        return True
    except GeneratorError:
        return False


# --- running one ------------------------------------------------------------


@dataclass
class Rendered:
    """What a generator produced, and everything the app wants to say about it."""

    polylines: List[Polyline]
    params: Dict
    detail: Dict


def render(gid: str, params: Optional[Dict] = None, project_path=None,
           quad: Optional[Quad] = None, area_name: Optional[str] = None, boundary_uv=(), seams=()) -> Rendered:
    """Run a generator and check what it gives back.

    `quad` is where the artwork sits, when it sits anywhere yet. An area-local
    generator with no quad draws against a placeholder and says so, so a piece
    can be created and named before it has been placed.
    """
    rec = get(gid, project_path)
    if not rec.ok or rec.fn is None:
        raise GeneratorError(rec.error or f"{gid} could not be loaded")
    values, reset = coerce(rec.params, params)
    ctx = _context(rec.space, quad, area_name, _seed_from(rec.params, values), boundary_uv, seams)
    pen_runs = []
    def draw():
        with _helper_imports(rec.path):
            drawing = rec.fn(values, ctx)
            lines = _normalise_output(drawing, gid)
            if getattr(drawing, "pen_runs", None):
                if rec.cacheable:
                    raise GeneratorError("Layered drawings require CACHEABLE = False")
                for color, count in drawing.pen_runs:
                    if not re.fullmatch(r"#[0-9a-fA-F]{6}", color) or type(count) is not int or count < 1:
                        raise GeneratorError("Invalid pen layer")
                    pen_runs.append([color.upper(), count])
                if sum(n for _, n in pen_runs) != len(lines):
                    raise GeneratorError("Every stroke needs a pen assignment")
            return lines, None

    try:
        if project_path is not None and rec.cacheable:
            roots = {rec.path.parent, shared_dir().resolve(), ROOT / "data", Path(project_path) / "assets"}
            try:
                inputs = [path_cache.directory_stamp(root) for root in sorted(roots)]
            except OSError:
                polylines, _ = draw()
            else:
                key = ["generator", rec.stamp, inputs, values, ctx.quad, ctx.area_name, ctx.boundary_uv, ctx.seams]
                polylines, _ = path_cache.rendered(project_path, key, draw)
        else:
            polylines, _ = draw()
    except GeneratorError:
        raise
    except BaseException as exc:                             # noqa: BLE001
        raise GeneratorError(describe_failure(exc, rec.path)) from None
    detail = {
        **({"pen_runs":pen_runs} if pen_runs else {}),
        "space": rec.space,
        "source": rec.stamp,
        "generator": gid,
        "generator_name": rec.name,
        "scope": rec.scope,
        "paths": len(polylines),
        "points": sum(len(pl) for pl in polylines),
        **({"seams":list(ctx.seams)} if ctx.seams else {}),
        **({"boundary_uv":list(map(list,ctx.boundary_uv))} if ctx.boundary_uv else {}),
        "area_size": [ctx.width, ctx.height] if ctx.placed else None,
        "placeholder": not ctx.placed and rec.space == AREA_LOCAL,
        "reset_params": reset,
        "error": None,
    }
    return Rendered(polylines=polylines, params=dict(values), detail=detail)
