"""Where projects live on disk, and the verbs that manage them.

One directory per project under `projects/`, named by a slug of its title. The
slug is an implementation detail of the filesystem - the title is what the user
sees and is free to repeat or contain anything - so renaming a project moves its
directory and duplicating it copies one wholesale.
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Dict, List, Optional

from .files import publish_new_file
from .project import DEFAULT_NAME, PROJECT_FILE, Project, ProjectError, slugify

ROOT = Path(__file__).resolve().parent.parent

# Read through the module at call time, never captured in a default argument,
# so tests can point it somewhere disposable.
PROJECTS_DIR = ROOT / "projects"


def projects_dir() -> Path:
    return Path(PROJECTS_DIR)


def _dir_for(slug: str) -> Path:
    return projects_dir() / slug


def _free_slug(name: str) -> str:
    base = slugify(name)
    slug, n = base, 2
    while _dir_for(slug).exists():
        slug = f"{base}-{n}"
        n += 1
    return slug


def list_projects() -> List[Dict]:
    """Every project on disk, newest first, with the title from inside it."""
    out: List[Dict] = []
    root = projects_dir()
    if not root.exists():
        return out
    for d in root.iterdir():
        if not (d / PROJECT_FILE).exists():
            continue
        name = d.name
        try:
            name = json.loads((d / PROJECT_FILE).read_text(encoding="utf-8")).get("name") or d.name
        except (OSError, ValueError):
            pass
        out.append({"slug": d.name, "name": name,
                    "modified": (d / PROJECT_FILE).stat().st_mtime})
    out.sort(key=lambda r: r["modified"], reverse=True)
    return out


def exists(slug: str) -> bool:
    return (_dir_for(slug) / PROJECT_FILE).exists()


def create(name: str = DEFAULT_NAME, *, starter_paper: bool = True) -> Project:
    """Create a project, optionally seeding the legacy corner-capture workflow."""
    path = _dir_for(_free_slug(name))
    path.mkdir(parents=True, exist_ok=True)
    project = Project.blank(path, name) if starter_paper else Project(path, name)
    return project.save()


def ensure_project(slug: str, name: Optional[str] = None) -> bool:
    """Create the named project without opening it; return whether it was created."""
    if slugify(slug) != slug:
        raise ProjectError("use a lowercase project slug made of words and hyphens")
    path = _dir_for(slug)
    document = path / PROJECT_FILE

    def existing():
        # Existing files, unrelated directories and symlinks are never targets.
        if not path.is_symlink() and document.is_file() and not document.is_symlink():
            try:
                data = json.loads(document.read_text(encoding="utf-8"))
            except (ValueError, UnicodeError):
                data = None
            if isinstance(data, dict) and isinstance(data.get("areas"), list):
                return False
        raise FileExistsError(f"{slug!r} is occupied by a different file or directory")

    if path.exists() or path.is_symlink():
        return existing()
    root = projects_dir()
    root.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=root, prefix=".poiesis-new-") as stage:
        project = Project.blank(Path(stage) / slug, (name or "").strip() or slug).save()
        try:
            path.mkdir()
        except FileExistsError:
            return existing()
        try:
            # A complete native document appears in one step, without replacing
            # anything another process may have created since the mkdir.
            publish_new_file(project.path / PROJECT_FILE, document)
        except OSError:
            try:
                path.rmdir()
            except OSError:
                pass  # Keep any files added by another process.
            raise
    return True


def open_project(slug: str) -> Project:
    path = _dir_for(slug)
    if not (path / PROJECT_FILE).exists():
        raise ProjectError(f"no project called {slug!r}")
    return Project.load(path)


def duplicate(slug: str, name: Optional[str] = None) -> Project:
    """Copy a project whole - assets and all - under a new title."""
    src = _dir_for(slug)
    if not (src / PROJECT_FILE).exists():
        raise ProjectError(f"no project called {slug!r}")
    original = Project.load(src)
    title = (name or f"{original.name} copy").strip() or f"{original.name} copy"
    dst = _dir_for(_free_slug(title))
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns(".tiled-plot"))
    copy = Project.load(dst)
    copy.name = title
    return copy.save()


def rename(slug: str, name: str) -> Project:
    """Retitle a project, moving its directory to match."""
    title = (name or "").strip()
    if not title:
        raise ProjectError("give the project a name")
    p = open_project(slug)
    p.name = title
    new_slug = slugify(title)
    if new_slug != slug:
        dst = _dir_for(_free_slug(title))
        p.path.rename(dst)
        p.path = dst
    return p.save()


def delete(slug: str) -> None:
    path = _dir_for(slug)
    if not (path / PROJECT_FILE).exists():
        raise ProjectError(f"no project called {slug!r}")
    shutil.rmtree(path)


def open_or_create(slug: Optional[str] = None,
                   legacy_corners: Optional[Path] = None) -> Project:
    """The project to start in: the one asked for, the newest, or a fresh one.

    On the very first run there is nothing to open, so a project is made - and
    that is the one moment a pre-projects calibration file is taken over, its
    corners becoming an ordinary drawing area.
    """
    if slug and exists(slug):
        return open_project(slug)
    existing = list_projects()
    if existing:
        return open_project(existing[0]["slug"])
    p = create(DEFAULT_NAME)
    if legacy_corners is not None and p.adopt_legacy_corners(Path(legacy_corners)):
        p.save()
    return p
