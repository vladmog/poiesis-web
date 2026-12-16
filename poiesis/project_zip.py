"""Poiesis portable v1. Both editions use the same native document and assets."""
from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

from . import generators, store
from .project import Project, ProjectError, PROJECT_FILE

MAX_BYTES = 256 * 1024**2
MAX_FILES = 4096
FORMAT = {"format": "poiesis-project", "version": 1}


class NeedsTrust(ProjectError):
    """No code has been loaded at this point."""


class NameConflict(ProjectError):
    def __init__(self, name, slug, token):
        self.detail = dict(name=name, slug=slug, conflict=token)


def validate_path(name):
    parts = name.split("/")
    if (not name or "\\" in name or ":" in name or "\0" in name or
            any(not part or part in (".", "..") or part.startswith(".") and part != ".collections"
                for part in parts)):
        raise ProjectError("Unsafe file name in project ZIP.")
    if name in ("manifest.json", PROJECT_FILE):
        return
    if len(parts) == 2 and parts[0] == "assets":
        return
    if len(parts) >= 2 and parts[0] in ("generators", "data"):
        return
    raise ProjectError("Unexpected file in project ZIP.")


def assets(project):
    names = set()
    for name in project.asset_names():
        if not isinstance(name, str) or "/" in name:
            raise ProjectError("Invalid project asset name.")
        validate_path("assets/" + name)
        names.add("assets/" + name)
    return names


def files(project):
    for name in sorted(assets(project)):
        yield name, project.path / name
    # Project-local programs can depend on sibling helpers and bundled collections.
    for directory in ("generators", "data"):
        for path in sorted((project.path / directory).rglob("*")):
            rel = path.relative_to(project.path)
            if any(p == "__pycache__" or p.startswith(".") and p != ".collections" for p in rel.parts):
                continue
            if path.is_file():
                yield rel.as_posix(), path
    # Carry referenced shared entry points without exporting the user's library.
    ids = {m.generator for a in project.artworks.ordered() for m in a.members if m.generator}
    for gid in sorted(ids):
        if not generators.ID_RE.fullmatch(gid) or gid.startswith("collection_"):
            continue
        name = gid + ".py"
        if not (project.path / "generators" / name).exists():
            yield "generators/" + name, generators.shared_dir() / name


def pack(project):
    output = BytesIO()
    raw = json.dumps(project.to_dict(), allow_nan=False).encode()
    manifest = json.dumps(FORMAT).encode()
    total = len(raw) + len(manifest)
    with ZipFile(output, "w", ZIP_DEFLATED, compresslevel=2) as z:
        z.writestr("manifest.json", manifest)
        z.writestr(PROJECT_FILE, raw)
        for name, path in files(project):
            validate_path(name)
            base = project.path if path.is_relative_to(project.path) else generators.shared_dir()
            if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(base.resolve()):
                raise ProjectError(f"Missing or unsafe project source: {name}")
            total += path.stat().st_size
            if total > MAX_BYTES or len(z.filelist) >= MAX_FILES:
                raise ProjectError("Project exceeds the 256 MiB or 4096 file limit.")
            z.write(path, name)
    if total > MAX_BYTES or output.tell() > MAX_BYTES:
        raise ProjectError("Project exceeds the 256 MiB limit.")
    return output.getvalue()


@contextmanager
def unpack(data, trusted_digest=None, decision=None):
    """Keep the original available for rollback until Studio adopts the new project."""
    try:
        with ZipFile(BytesIO(data)) as z:
            yield from _restore(z, data, trusted_digest, decision)
    except ProjectError:
        raise
    except Exception as exc:
        raise ProjectError("Could not open this ZIP. Check the project file and available storage.") from exc


def _restore(z, data, trusted_digest, decision):
    entries = z.infolist()
    if len(entries) > MAX_FILES or sum(i.file_size for i in entries) > MAX_BYTES:
        raise ProjectError("Project exceeds the 256 MiB or 4096 file limit.")
    seen = set()
    for info in entries:
        validate_path(info.orig_filename)
        key = info.filename.casefold()
        if (key in seen or info.flag_bits & 1 or info.compress_type not in (ZIP_DEFLATED, ZIP_STORED)
                or info.external_attr >> 28 == 10):
            raise ProjectError("Duplicate, linked, encrypted or unsupported ZIP entry.")
        seen.add(key)
    if "manifest.json" not in z.namelist() or json.loads(z.read("manifest.json")) != FORMAT:
        raise ProjectError("Choose a Poiesis project ZIP exported from Studio or Web.")
    doc = json.loads(z.read(PROJECT_FILE))
    if (not all(isinstance(doc.get(k), list) for k in ("areas", "artworks"))
            or not isinstance(doc.get("name"), str) or "schema_version" not in doc):
        raise ProjectError("Invalid project document.")
    root = store.projects_dir()
    title = doc["name"].strip()
    if not title:
        raise ProjectError("The project needs a name.")
    library = store.list_projects()
    titles = {row["name"].strip().casefold() for row in library}
    matches = [row for row in library if row["name"].strip().casefold() == title.casefold()]
    dest = None
    if matches and decision != "copy":
        row = matches[0]
        dest = root / row["slug"]
        if dest.is_symlink() or (dest / PROJECT_FILE).is_symlink():
            raise ProjectError("Cannot replace a linked project.")
        token = sha256(sha256(data).digest() + dest.name.encode() + (dest / PROJECT_FILE).read_bytes()).hexdigest()
        if decision != token:
            raise NameConflict(title, dest.name, token)
    elif decision and decision != "copy":
        raise ProjectError("The original project changed. Please import again.")
    with TemporaryDirectory(dir=root, prefix=".import-") as tmp:
        stage = Path(tmp) / "project"
        stage.mkdir()
        project = Project.from_dict(doc, stage)
        # Reject non-finite values before geometry or JSON responses are generated.
        json.dumps(doc, allow_nan=False)
        if assets(project) != {n for n in z.namelist() if n.startswith("assets/")}:
            raise ProjectError("The ZIP does not match the project's asset list.")
        digest = None
        for info in entries:
            name = info.filename
            if name == "manifest.json":
                continue
            if name.startswith(("generators/", "data/")):
                # Identical built-ins stay shared and need no trust prompt.
                if name.startswith("generators/") and name.count("/") == 1 and name.endswith(".py"):
                    local = generators.shared_dir() / Path(name).name
                    if local.is_file() and local.read_bytes() == z.read(info):
                        continue
                digest = digest or sha256(data).hexdigest()
                if trusted_digest != digest:
                    raise NeedsTrust(digest)
            target = stage / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as out, z.open(info) as src:
                shutil.copyfileobj(src, out)
        project = Project.load(stage, preserve_empty_selection=True)
        if project.notes:
            raise ProjectError("Import stopped before changing any project. " + project.notes[0])
        project.name = title
        replacing = dest is not None
        if not replacing:
            index = 2
            while project.name.casefold() in titles:
                project.name = f"{title} ({index})"
                index += 1
            dest = root / store._free_slug(project.name)
        project.save()
        backup = Path(tmp) / "previous"
        if replacing:
            dest.rename(backup)
        try:
            stage.rename(dest)
            project.path = dest
            yield project, backup if replacing else None
        except Exception:
            if not stage.exists():
                dest.rename(stage)
            if replacing:
                backup.rename(dest)
            raise
