"""Bounded, project-scoped history for the running Studio session."""
from collections import OrderedDict
from dataclasses import dataclass, field
import json
from uuid import uuid4

from .photo_source import asset_path
from .project import Project, ProjectError


@dataclass
class Snapshot:
    document: bytes
    assets: dict
    frame: str = field(default_factory=lambda: uuid4().hex)

    def sources_match(self, project):
        # Restoring in place is read-only when every referenced source still
        # has the identity recorded with the snapshot.
        for name in project.asset_names():
            saved = self.assets.get(name)
            if saved is None:
                return False
            try:
                stat = asset_path(project.path, name).stat()
            except (OSError, ValueError):
                return False
            if (stat.st_ino, stat.st_mtime_ns, stat.st_size) != saved[0]:
                return False
        return True

    def document_at(self, path, name):
        data = json.loads(self.document)
        data["name"] = name
        return Project.from_dict(data, path)

    def restore(self, path, name):
        project = self.document_at(path, name)
        for filename, (_, original) in self.assets.items():
            asset_path(path, filename).write_bytes(original)
        project.notes.extend(project.load_geometry())
        return project


class History:
    def __init__(self):
        self.projects = OrderedDict()

    def project_key(self, path):
        stat = path.stat()
        return stat.st_dev, stat.st_ino

    def status(self, path):
        entries, index, _ = self.projects.get(self.project_key(path), ([], 0, None))
        return {"undo": index > 0, "redo": index + 1 < len(entries)}

    def frames(self, path):
        entries, index, _ = self.projects.get(self.project_key(path), ([], 0, None))
        if not entries:
            return {}
        return {name: entries[i].frame for name, i in
                (("current", index), ("undo", index - 1), ("redo", index + 1))
                if 0 <= i < len(entries)}

    def version(self, path):
        return self.projects.get(self.project_key(path), ([], 0, ""))[2]

    def forget(self, key):
        self.projects.pop(key, None)

    def target(self, path, direction):
        if not self.status(path)[direction]:
            raise ProjectError(f"Nothing to {direction}")
        entries, index, _ = self.projects[self.project_key(path)]
        return entries[index + (-1 if direction == "undo" else 1)]

    def record(self, project, direction=None):
        key = self.project_key(project.path)
        entries, index, _ = self.projects.get(key, ([], 0, None))
        previous = entries[index] if entries else None
        data = project.to_dict()
        for field in ("selected_artwork", "selected_area", "name"):
            data.pop(field, None)
        document = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
        assets = {}
        for name in project.asset_names():
            try:
                source = asset_path(project.path, name)
                stat = source.stat()
                stamp = (stat.st_ino, stat.st_mtime_ns, stat.st_size)
                old = previous.assets.get(name) if previous else None
                assets[name] = old if old and old[0] == stamp else (stamp, source.read_bytes())
            except (OSError, ValueError):
                continue
        snapshot = Snapshot(document, assets)
        if direction:
            index += -1 if direction == "undo" else 1
            snapshot.frame = entries[index].frame
            entries[index] = snapshot
        elif previous and previous.document == document and previous.assets == assets:
            return
        else:
            entries = entries[:index + 1] + [snapshot]
            entries = entries[-51:]
            # Unchanged source buffers are shared across edits.
            retained = {}
            for start in range(len(entries)-1, -1, -1):
                for _, blob in entries[start].assets.values():
                    retained[id(blob)] = len(blob)
                if sum(retained.values()) > 128 * 1024**2 and start < len(entries)-2:
                    entries = entries[start+1:]
                    break
            index = len(entries)-1
        self.projects[key] = entries, index, uuid4().hex
        self.projects.move_to_end(key)
        if len(self.projects) > 8:
            self.projects.popitem(last=False)
