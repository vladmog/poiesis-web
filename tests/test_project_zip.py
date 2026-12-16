import io
import json
from zipfile import ZipFile

import pytest
from poiesis import project_zip as archive, store
from poiesis.project import ProjectError


@pytest.fixture
def original(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "PROJECTS_DIR", tmp_path / "projects")
    p = store.create("Ink")
    p.import_svg('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><path d="M0 0L50 50"/></svg>', "Line")
    p.visual_graph = {"nodes": [{"id": "out", "kind": "readout"}], "wires": []}
    p.variables = {"definitions": [{"type": "number", "name": "size", "value": 5}]}
    return p.save()


def conflict(data):
    with pytest.raises(archive.NameConflict) as caught, archive.unpack(data):
        pytest.fail("premature overwrite")
    return caught.value.detail["conflict"]


def test_copy(original):
    (original.assets_dir / "unrelated.txt").write_text("private")
    data = archive.pack(original)
    conflict(data)
    with archive.unpack(data, decision="copy") as (copy, backup):
        assert backup is None
        assert copy.name == "Ink (2)"
        assert not (copy.assets_dir / "unrelated.txt").exists()
        assert copy.to_dict() == {**original.to_dict(), "name":copy.name}
    assert store.open_project(copy.slug).artworks.ordered()[0].members[0].polylines
    assert len(store.list_projects()) == 2


def test_stale_confirmation_and_rollback(original):
    data = archive.pack(original)
    token = conflict(data)
    original.import_text("Before", "Text")
    original.save()
    with pytest.raises(archive.NameConflict), archive.unpack(data, decision=token):
        pytest.fail()
    token = conflict(data)
    with pytest.raises(ProjectError), archive.unpack(data, decision=token):
        raise ValueError("failure during opening")
    assert len(store.open_project(original.slug).artworks.ordered()) == 2
    with archive.unpack(data, decision=token) as (opened, backup):
        assert backup.exists() and opened.slug == original.slug
    assert len(store.open_project(original.slug).artworks.ordered()) == 1
    assert len(store.list_projects()) == 1


@pytest.mark.parametrize("change", ["../outside", "assets/../file", "/absolute", "missing", "bad", "case", "future"])
def test_invalid(original, change):
    source = ZipFile(io.BytesIO(archive.pack(original)))
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as z:
        for name in source.namelist():
            data = source.read(name)
            if name.startswith("assets/"):
                if change == "missing":
                    continue
                if change == "case":
                    z.writestr(name.upper(), data)
                if change.startswith((".", "/", "assets/")):
                    name = change
            if name == "project.json" and change == "future":
                data = json.dumps({**json.loads(data),"schema_version":999})
            z.writestr(name, data)
    with pytest.raises(ProjectError), archive.unpack(b"bad" if change=="bad" else buffer.getvalue(),decision="copy"):
        pytest.fail()
    assert len(store.list_projects()) == 1


def test_trust(original):
    folder = original.path / "generators"
    folder.mkdir()
    (folder / "example.py").write_text("NAME='Test'")
    data = archive.pack(original)
    with pytest.raises(archive.NeedsTrust) as e, archive.unpack(data,decision="copy"):
        pytest.fail()
    with archive.unpack(data,str(e.value),"copy") as (copy, _):
        assert (copy.path/"generators/example.py").read_text() == "NAME='Test'"
