import json
import time
from pathlib import Path
from xml.etree import ElementTree

import pytest
from fastapi.testclient import TestClient

from poiesis import server, settings as settings_mod, store
from poiesis.server import create_app

WIDE_SVG = ('<svg xmlns="http://www.w3.org/2000/svg" width="3in" height="1in" '
            'viewBox="0 0 300 100"><rect x="0" y="0" width="300" height="100" '
            'fill="none" stroke="black"/></svg>')

# A second file on the same 3 x 1 in page, off to the right of the first.
RIGHT_SVG = ('<svg xmlns="http://www.w3.org/2000/svg" width="3in" height="1in" '
             'viewBox="0 0 300 100"><rect x="200" y="0" width="100" height="100" '
             'fill="none" stroke="black"/></svg>')

QUAD = ((1, 1), (9, 1), (9, 5), (1, 5))          # 8 x 4 in, 2:1


@pytest.fixture
def client(tmp_path, monkeypatch):
    # Keep saved state out of the real profiles and projects directories: these
    # tests change settings and write projects, and must not leave the user's
    # own files rewritten.
    monkeypatch.setattr(store, "PROJECTS_DIR", tmp_path / "projects")
    monkeypatch.setattr(server, "LEGACY_CORNERS_PATH", tmp_path / "calibration.json")
    monkeypatch.setattr(settings_mod, "PROFILE_DIR", tmp_path)
    monkeypatch.setattr(settings_mod, "SETTINGS_PATH", tmp_path / "settings.json")
    app = create_app(mock=True)
    with TestClient(app) as c:
        yield c


# --- helpers ----------------------------------------------------------------

def connect(c):
    assert c.post("/api/connect").status_code == 200


def project(c):
    return c.get("/api/project").json()


def first_area(c):
    return project(c)["areas"][0]["id"]


def test_project_lifecycle_waits_for_tiled_ledger_even_after_device_is_idle(client):
    st = server.STATE
    original = st.project
    st.tiled_runs.add("pending-confirmation")
    for method, path, body in [
        ("POST", "/api/projects/new", {"name": "New"}),
        ("POST", "/api/projects/open", {"slug": original.slug}),
        ("POST", "/api/projects/duplicate", {"slug": original.slug}),
        ("POST", "/api/projects/delete", {"slug": original.slug}),
        ("PUT", "/api/project/name", {"name": "Renamed"}),
    ]:
        response = client.request(method, path, json=body)
        assert response.status_code == 409, response.text
        assert st.project is original and original.path.exists()
    st.tiled_runs.clear()
    assert client.put("/api/project/name", json={"name": "Renamed"}).status_code == 200


def test_project_rename_declines_during_tiled_admission(client):
    from threading import Event, Thread

    st = server.STATE
    original = st.project
    held, done = Event(), Event()
    def admission():
        with st.project_lifecycle_lock:
            held.set()
            done.wait(3)
    worker = Thread(target=admission)
    worker.start()
    try:
        assert held.wait(2)
        response = client.put("/api/project/name", json={"name":"Moved"})
        assert response.status_code == 409 and st.project is original
    finally:
        done.set()
        worker.join()


def set_area(c, quad=QUAD, aid=None):
    """Give a drawing area its four corners outright."""
    aid = aid or first_area(c)
    body = {k: list(v) for k, v in zip(("tl", "tr", "br", "bl"), quad)}
    r = c.put(f"/api/areas/{aid}/corners", json={"corners": body})
    assert r.status_code == 200, r.text
    return aid


def import_svg(c, data=WIDE_SVG, name="wide.svg"):
    r = c.post("/api/artwork/svg/upload",
               files={"file": (name, data, "image/svg+xml")})
    assert r.status_code == 200, r.text
    return r.json()["artworks"][-1]["id"]


def import_text(c, text="POIESIS", **options):
    r = c.post("/api/artwork/text", json={"text": text, "options": options})
    assert r.status_code == 200, r.text
    return r.json()["artworks"][-1]["id"]


def place(c, aid, **placement):
    r = c.put(f"/api/artwork/{aid}/placement", json=placement)
    assert r.status_code == 200, r.text
    return r.json()


def plan(c, scope="all", pid=None, **kw):
    return c.post("/api/plan", json={"scope": scope, "id": pid, **kw})


def artwork_of(c, aid):
    return next(a for a in project(c)["artworks"] if a["id"] == aid)


def area_of(c, aid):
    return next(a for a in project(c)["areas"] if a["id"] == aid)


def same_quad(actual, expected, tol=1e-6):
    """Compare two quads corner by corner - approx refuses nested sequences."""
    assert actual is not None, "the area does not resolve"
    assert len(actual) == len(expected)
    for got, want in zip(actual, expected):
        assert got == pytest.approx(list(want), abs=tol), (actual, expected)
    return True


# --- status and connection --------------------------------------------------

def test_status_before_connecting(client):
    st = client.get("/api/status").json()
    assert st["connected"] is False
    assert st["position_known"] is False


def test_connect_reports_home(client):
    connect(client)
    st = client.get("/api/status").json()
    assert st["connected"] and st["position"] == [0.0, 0.0]


def test_jog_before_connect_is_rejected(client):
    assert client.post("/api/jog", json={"dx": 1, "dy": 0}).status_code == 409


def test_server_refuses_to_move_while_position_unknown(client):
    connect(client)
    client.post("/api/motors", json={"on": False})
    assert client.post("/api/jog", json={"dx": 1, "dy": 0}).status_code == 409


def test_server_refuses_corner_capture_while_position_unknown(client):
    connect(client)
    aid = first_area(client)
    client.post("/api/motors", json={"on": False})
    r = client.post(f"/api/areas/{aid}/corner", json={"which": "tl"})
    assert r.status_code == 409
    assert "position unknown" in r.json()["detail"]


def test_motors_on_without_assertion_keeps_position_unknown(client):
    connect(client)
    client.post("/api/motors", json={"on": False})
    st = client.post("/api/motors", json={"on": True}).json()
    assert st["motors_on"] and st["position_known"] is False


def test_motors_on_with_assertion_restores_position(client):
    connect(client)
    client.post("/api/goto", json={"x": 2, "y": 2})
    client.post("/api/motors", json={"on": False})
    st = client.post("/api/motors", json={"on": True, "assert_unmoved": True}).json()
    assert st["position_known"] and st["position"] == [2.0, 2.0]


def test_reset_to_home_recovers(client):
    connect(client)
    client.post("/api/motors", json={"on": False})
    st = client.post("/api/reset_to_home").json()
    assert st["position_known"] and st["position"] == [0.0, 0.0]


# --- drawing areas ----------------------------------------------------------

def test_a_new_project_has_one_area_waiting_for_corners(client):
    p = project(client)
    assert p["project"]["name"] == "Untitled"
    assert [a["name"] for a in p["areas"]] == ["Paper"]
    assert p["areas"][0]["quad"] is None


def test_corners_can_be_captured_by_jogging(client):
    connect(client)
    aid = first_area(client)
    for which, (x, y) in zip(("tl", "tr", "br", "bl"), QUAD):
        client.post("/api/goto", json={"x": x, "y": y})
        r = client.post(f"/api/areas/{aid}/corner", json={"which": which})
        assert r.status_code == 200, r.text
    assert area_of(client, aid)["quad"] == [list(p) for p in QUAD]


def test_a_partly_captured_area_still_shows_the_corners_it_has(client):
    connect(client)
    aid = first_area(client)
    client.post("/api/goto", json={"x": 2, "y": 2})
    client.post(f"/api/areas/{aid}/corner", json={"which": "tl"})
    row = area_of(client, aid)
    assert row["quad"] is None                       # not usable yet
    assert row["corners"]["tl"] == [2.0, 2.0]        # but visible in the preview


def test_an_unknown_corner_name_is_rejected(client):
    connect(client)
    aid = first_area(client)
    assert client.post(f"/api/areas/{aid}/corner",
                       json={"which": "middle"}).status_code == 400


def test_an_area_reports_its_extent_aspect_and_skew(client):
    aid = set_area(client)
    row = area_of(client, aid)
    assert row["extent_in"] == pytest.approx([8.0, 4.0])
    assert row["aspect"]["common"] == "2 : 1"
    assert row["skew"]["edge_pct"] == pytest.approx(0.0)


def test_an_area_can_be_typed_in_inches(client):
    r = client.post("/api/areas", json={
        "name": "Card", "u": 1, "v": 1, "w": 2, "h": 3, "units": "in"})
    assert r.status_code == 200, r.text
    row = r.json()["areas"][-1]
    assert row["extent_in"] == pytest.approx([2.0, 3.0])
    assert row["quad"][0] == pytest.approx([1.0, 1.0])


def test_an_area_can_be_typed_in_millimetres(client):
    r = client.post("/api/areas", json={
        "name": "Chip", "u": 0, "v": 0, "w": 50.8, "h": 25.4, "units": "mm"})
    assert r.json()["areas"][-1]["extent_in"] == pytest.approx([2.0, 1.0])


def test_an_area_can_be_typed_as_a_fraction_of_the_machine(client):
    r = client.post("/api/areas", json={
        "name": "Half", "u": 0, "v": 0, "w": 0.5, "h": 0.5, "units": "norm"})
    travel = r.json()["travel"]
    assert r.json()["areas"][-1]["extent_in"] == pytest.approx(
        [travel[0] / 2, travel[1] / 2])


def test_a_nested_area_is_a_fraction_of_its_parent(client):
    parent = set_area(client)
    r = client.post("/api/areas", json={
        "name": "Panel", "parent": parent, "u": 0.25, "v": 0.2, "w": 0.5, "h": 0.6})
    row = r.json()["areas"][-1]
    assert row["parent_name"] == "Paper" and row["depth"] == 1
    assert row["quad"][0] == pytest.approx([3.0, 1.8])
    assert row["extent_in"] == pytest.approx([4.0, 2.4])


def test_a_nested_area_moves_with_its_parent(client):
    parent = set_area(client)
    child = client.post("/api/areas", json={
        "name": "Panel", "parent": parent,
        "u": 0.25, "v": 0.2, "w": 0.5, "h": 0.6}).json()["areas"][-1]["id"]

    moved = tuple((x + 1, y + 2) for x, y in QUAD)
    set_area(client, moved, aid=parent)

    assert area_of(client, child)["quad"][0] == pytest.approx([4.0, 3.8])


def test_a_decoupled_area_stays_where_it_was(client):
    parent = set_area(client)
    child = client.post("/api/areas", json={
        "name": "Panel", "parent": parent,
        "u": 0.25, "v": 0.2, "w": 0.5, "h": 0.6}).json()["areas"][-1]["id"]
    before = area_of(client, child)["quad"]

    assert client.post(f"/api/areas/{child}/decouple").status_code == 200
    set_area(client, tuple((x + 1, y + 2) for x, y in QUAD), aid=parent)

    same_quad(area_of(client, child)["quad"], before)
    assert area_of(client, child)["coupled"] is False


def test_recoupling_leaves_the_area_put_and_following_again(client):
    parent = set_area(client)
    child = client.post("/api/areas", json={
        "name": "Panel", "parent": parent,
        "u": 0.25, "v": 0.2, "w": 0.5, "h": 0.6}).json()["areas"][-1]["id"]

    client.post(f"/api/areas/{child}/decouple")
    set_area(client, tuple((x + 1, y + 2) for x, y in QUAD), aid=parent)
    frozen = area_of(client, child)["quad"]

    assert client.post(f"/api/areas/{child}/couple").status_code == 200
    same_quad(area_of(client, child)["quad"], frozen)
    assert area_of(client, child)["coupled"] is True


def test_an_area_cannot_be_nested_inside_its_own_child(client):
    parent = set_area(client)
    child = client.post("/api/areas", json={
        "name": "Panel", "parent": parent,
        "u": 0, "v": 0, "w": 0.5, "h": 0.5}).json()["areas"][-1]["id"]
    r = client.put(f"/api/areas/{parent}/parent", json={"parent": child})
    assert r.status_code == 400 and "inside itself" in r.json()["detail"]


def test_a_nested_area_accepts_physical_units_on_creation_and_revision(client):
    parent = set_area(client)
    response = client.post("/api/areas", json={
        "name": "Panel", "parent": parent,
        "u": 25.4, "v": 12.7, "w": 2, "h": 25.4, "units": "mm"})
    assert response.status_code == 200, response.text
    row = response.json()["areas"][-1]
    assert row["quad"][0] == pytest.approx([2, 1.5])
    assert row["extent_in"] == pytest.approx([2 / 25.4, 1])
    r = client.put(f"/api/areas/{row['id']}/rect",
                   json={"u": 0, "v": 0, "w": 2, "h": 1, "units": "in"})
    assert r.status_code == 200, r.text
    assert area_of(client, row["id"])["rect"] == pytest.approx([0, 0, .25, .25])


def test_deleting_an_area_keeps_its_children_where_they_are(client):
    parent = set_area(client)
    child = client.post("/api/areas", json={
        "name": "Panel", "parent": parent,
        "u": 0.25, "v": 0.2, "w": 0.5, "h": 0.6}).json()["areas"][-1]["id"]
    before = area_of(client, child)["quad"]

    r = client.delete(f"/api/areas/{parent}")
    assert r.status_code == 200
    same_quad(area_of(client, child)["quad"], before)
    assert area_of(client, child)["parent"] is None


def test_a_folded_area_is_refused_at_plan_time(client):
    aid = set_area(client, ((0, 0), (10, 0), (0, 5), (10, 5)))   # a bowtie
    import_svg(client)
    r = plan(client)
    assert r.status_code == 400
    assert "convex" in r.json()["detail"]


def test_areas_are_renamed_without_colliding(client):
    aid = set_area(client)
    client.post("/api/areas", json={"name": "Panel", "parent": aid,
                                    "u": 0, "v": 0, "w": 0.5, "h": 0.5})
    r = client.put(f"/api/areas/{aid}/name", json={"name": "Panel"})
    assert r.status_code == 200
    names = [a["name"] for a in r.json()["areas"]]
    assert len(set(names)) == len(names)


def test_tracing_an_area_walks_the_pen_round_it(client):
    connect(client)
    aid = set_area(client)
    r = client.post(f"/api/areas/{aid}/trace")
    assert r.status_code == 200
    assert r.json()["position"] == [1.0, 1.0]      # back at the first corner
    assert r.json()["pen_up"] is True


# --- artwork ----------------------------------------------------------------

def test_importing_an_svg_reports_its_true_aspect(client):
    aid = import_svg(client)
    art = artwork_of(client, aid)
    assert art["kind"] == "svg"
    assert art["width_in"] / art["height_in"] == pytest.approx(3.0, rel=1e-3)


def test_imported_artwork_lands_in_the_selected_area(client):
    area = set_area(client)
    aid = import_svg(client)
    assert artwork_of(client, aid)["area"] == area


def test_several_svgs_can_be_imported_and_named(client):
    set_area(client)
    a = import_svg(client, WIDE_SVG, "one.svg")
    b = import_svg(client, RIGHT_SVG, "two.svg")
    client.put(f"/api/artwork/{a}/name", json={"name": "Title block"})
    names = [x["name"] for x in project(client)["artworks"]]
    assert names == ["Title block", "two.svg"]
    assert len(project(client)["artworks"]) == 2


def test_a_bad_svg_is_reported_not_crashed(client):
    r = client.post("/api/artwork/svg/upload",
                    files={"file": ("bad.svg", "<not-svg>", "image/svg+xml")})
    assert r.status_code == 400
    assert "svg" in r.json()["detail"].lower()


def test_tmesis_handoff_upserts_a_linked_sheet(client):
    capabilities = client.get("/api/integration/capabilities")
    assert capabilities.status_code == 200
    assert "svg-upsert" in capabilities.json()["features"]
    body = {
        "source_project_id": "tmesis-project-a",
        "sheet_id": "sheet-01",
        "name": "Tmesis sheet 01",
        "units": "mm",
        "width": 215,
        "height": 300,
        "mapping_mode": "physical",
        "svg": WIDE_SVG,
        "operation_groups": {"outlines": ["A-01"]},
    }
    first = client.post("/api/integration/tmesis/upsert", json=body)
    assert first.status_code == 200, first.text
    assert first.json()["handoff"]["created"] is True
    artwork_id = first.json()["handoff"]["artwork_id"]
    body["svg"] = RIGHT_SVG
    second = client.post("/api/integration/tmesis/upsert", json=body)
    assert second.status_code == 200, second.text
    assert second.json()["handoff"] == {
        "artwork_id": artwork_id, "created": False, "sheet_id": "sheet-01"}
    assert len(project(client)["artworks"]) == 1


def test_a_missing_file_path_is_reported(client):
    assert client.post("/api/artwork/svg",
                       json={"path": "/nope/missing.svg"}).status_code == 404


def test_text_becomes_artwork_like_any_other(client):
    set_area(client)
    aid = import_text(client, "POIESIS", size_in=0.5)
    art = artwork_of(client, aid)
    assert art["kind"] == "text" and art["path_count"] > 0
    assert art["croppable"] is False


def test_fonts_listed(client):
    f = client.get("/api/fonts").json()
    assert any(x["name"] == "futural" for x in f["fonts"])


def test_artwork_can_be_moved_between_areas(client):
    first = set_area(client)
    second = client.post("/api/areas", json={
        "name": "Second", "u": 0, "v": 0, "w": 2, "h": 2,
        "units": "in"}).json()["areas"][-1]["id"]
    aid = import_svg(client)
    client.put(f"/api/artwork/{aid}/area", json={"area": second})
    assert artwork_of(client, aid)["area_name"] == "Second"


def test_deleting_an_area_leaves_its_artwork_unassigned(client):
    area = set_area(client)
    aid = import_svg(client)
    client.delete(f"/api/areas/{area}")
    art = artwork_of(client, aid)
    assert art["area"] is None


# --- merging ----------------------------------------------------------------

def test_merging_keeps_the_files_own_relative_positions(client):
    set_area(client)
    a = import_svg(client, WIDE_SVG, "left.svg")
    b = import_svg(client, RIGHT_SVG, "right.svg")
    solo = artwork_of(client, b)["full_size_in"]

    r = client.post("/api/artwork/merge", json={"ids": [a, b]})
    assert r.status_code == 200
    merged = r.json()["artworks"][0]
    assert merged["merged"] is True and len(merged["members"]) == 2
    # The union is the wide file's full 3 in, not the narrow one re-centred.
    assert merged["full_size_in"][0] == pytest.approx(3.0, rel=1e-3)
    assert solo[0] < 1.5


def test_merging_files_from_different_pages_warns(client):
    set_area(client)
    a = import_svg(client, WIDE_SVG, "left.svg")
    other = ('<svg xmlns="http://www.w3.org/2000/svg" width="5in" height="4in" '
             'viewBox="0 0 500 400"><rect x="0" y="0" width="100" height="100" '
             'fill="none" stroke="black"/></svg>')
    b = import_svg(client, other, "big.svg")
    merged = client.post("/api/artwork/merge", json={"ids": [a, b]}).json()["artworks"][0]
    assert merged["page_mismatch"]["differing"] == ["big.svg"]


def test_splitting_a_merge_restores_the_pieces(client):
    set_area(client)
    a = import_svg(client, WIDE_SVG, "left.svg")
    b = import_svg(client, RIGHT_SVG, "right.svg")
    merged = client.post("/api/artwork/merge", json={"ids": [a, b]}).json()["artworks"][0]

    r = client.post(f"/api/artwork/{merged['id']}/split")
    names = sorted(x["name"] for x in r.json()["artworks"])
    assert names == ["left.svg", "right.svg"]


def test_text_cannot_be_merged_into_a_drawing(client):
    set_area(client)
    a = import_svg(client)
    t = import_text(client, "words")
    r = client.post("/api/artwork/merge", json={"ids": [a, t]})
    assert r.status_code == 400


# --- planning and plotting --------------------------------------------------

def test_planning_needs_something_to_draw(client):
    set_area(client)
    assert plan(client).status_code == 400


def test_planning_needs_the_area_to_have_corners(client):
    import_svg(client)
    r = plan(client)
    assert r.status_code == 400 and "corners" in r.json()["detail"]


def test_a_plan_returns_mapped_geometry_and_an_estimate(client):
    set_area(client)
    import_svg(client)
    p = plan(client).json()
    assert p["bounds"]["ok"] and p["polylines"]
    assert p["estimate"]["time_estimate"] > 0
    assert p["pieces"][0]["quad"] == [[1, 1], [9, 1], [9, 5], [1, 5]]


def test_a_plan_preserves_the_aspect_of_non_square_art(client):
    set_area(client)                            # 2:1 area
    import_svg(client)                          # 3:1 art
    fit = plan(client).json()["pieces"][0]["fit"]
    w, h = fit["size_in"]
    assert w / h == pytest.approx(3.0, rel=1e-3)
    assert fit["letterbox"][1] > 0


def test_stretch_fills_the_area(client):
    set_area(client)
    aid = import_svg(client)
    place(client, aid, fit_mode="stretch")
    assert plan(client).json()["pieces"][0]["fit"]["size_in"] == pytest.approx((8.0, 4.0))


def test_each_artwork_keeps_its_own_placement(client):
    set_area(client)
    a = import_svg(client, WIDE_SVG, "a.svg")
    b = import_svg(client, WIDE_SVG, "b.svg")
    place(client, a, fit_mode="stretch", rotate_deg=30, margin=0.5)

    assert artwork_of(client, b)["fit_mode"] == "contain"
    assert artwork_of(client, b)["rotate_deg"] == 0
    assert artwork_of(client, b)["margin"] == 0


def test_oversized_actual_size_art_keeps_placement_and_plots_the_reachable_part(client, monkeypatch):
    set_area(client, ((1, 1), (1.5, 1), (1.5, 1.2), (1, 1.2)))
    aid = import_svg(client)
    place(client, aid, fit_mode="actual")
    planned = plan(client).json()
    assert planned["pieces"][0]["fit"]["overflow"] is True
    assert planned["estimate"]["time_estimate"] > 0
    assert not planned["bounds"]["ok"] and planned["bounds"]["areas"] == ["Paper"]
    sent = []
    monkeypatch.setattr(server.STATE.device, "start_plot", lambda svg, *_: sent.append(svg) or {})
    r = client.post("/api/plot", json={"scope": "all"})
    assert r.status_code == 200 and r.json()["warning"]
    assert sent == [client.get("/api/plot/svg").json()["svg"]]
    assert planned["polylines"] and planned["polylines"] != planned["pieces"][0]["polylines"]


def test_parked_work_is_a_noop_and_can_be_moved_back_to_print(client, monkeypatch):
    set_area(client, ((-6, 1), (-3, 1), (-3, 2), (-6, 2)))
    aid = import_svg(client)
    planned = plan(client).json()
    assert planned["polylines"] == [] and planned["estimate"] is None
    assert planned["pieces"][0]["polylines"] and planned["pieces"][0]["plot_path_count"] == 0
    assert planned["bounds"]["areas"] == ["Paper"]
    monkeypatch.setattr(server.STATE.device, "start_plot", lambda *_: pytest.fail("moved for parked work"))
    before = client.get("/api/status").json()
    result = client.post("/api/plot", json={"scope": "artwork", "id": aid})
    assert result.status_code == 200
    assert result.json()["skipped"] and "warning" not in result.json()
    assert before == client.get("/api/status").json()
    assert "<polyline" not in client.get("/api/plot/svg").json()["svg"]
    set_area(client, ((1, 1), (4, 1), (4, 2), (1, 2)))
    ready = plan(client, estimate=False).json()
    assert ready["bounds"]["ok"] and ready["pieces"][0]["plot_path_count"] > 0
    assert ready["polylines"] == ready["pieces"][0]["polylines"]
    assert ready["pieces"][0]["artwork"] == aid


def test_separate_inside_and_parked_drawings_do_not_warn(client, monkeypatch):
    paper = set_area(client)
    inside = import_svg(client)
    outside = client.post("/api/areas", json={"name": "Parking", "units": "in",
                          "u": -8, "v": 2, "w": 3, "h": 1}).json()["project"]["selected_area"]
    parked = import_svg(client)
    client.put(f"/api/artwork/{inside}/area", json={"area": paper}).raise_for_status()
    client.put(f"/api/artwork/{parked}/area", json={"area": outside}).raise_for_status()
    pieces = {p["artwork"]: p for p in plan(client).json()["pieces"]}
    assert pieces[inside]["in_bounds"] and pieces[inside]["plot_path_count"]
    assert not pieces[parked]["plot_path_count"]
    monkeypatch.setattr(server.STATE.device, "start_plot", lambda *_: {"busy": True})
    result = client.post("/api/plot", json={"scope": "all"})
    assert result.status_code == 200 and "warning" not in result.json()


def test_mixed_job_exports_and_simulates_only_the_clipped_strokes(client):
    connect(client)
    contour = set_area(client, ((-1, 1), (2, 1), (2, 5), (-1, 5)))
    crossing = import_svg(client, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 80">'
                          '<path d="M30 0L0 20L0 60L30 80"/></svg>', "crossing.svg")
    place(client, crossing, fit_mode="stretch")
    parked = client.post("/api/areas", json={"name": "Parking", "units": "in",
                         "u": -8, "v": 2, "w": 3, "h": 1}).json()["areas"][-1]["id"]
    other = import_svg(client)
    client.put(f"/api/artwork/{other}/area", json={"area": parked}).raise_for_status()
    client.put(f"/api/artwork/{crossing}/area", json={"area": contour}).raise_for_status()
    result = plan(client).json()
    # The middle two vertices lie at x=-1. The pen crosses the left edge at
    # two different heights, so the intervening motion must be pen-up.
    expected = [[(2, 1), (0, 5 / 3)], [(0, 13 / 3), (2, 5)]]
    assert len(result["polylines"]) == len(expected)
    for line, want in zip(result["polylines"], expected):
        assert len(line) == 2
        for point, target in zip(line, want):
            assert point == pytest.approx(target, abs=.0001)
    assert {p["artwork"]: p["plot_path_count"] for p in result["pieces"]} == {crossing: 2, other: 0}
    exported = client.get("/api/plot/svg").json()["svg"]
    nodes = ElementTree.fromstring(exported).findall(".//{*}polyline")
    assert len(nodes) == len(expected)
    for node, want in zip(nodes, expected):
        points = [tuple(float(value) for value in pair.split(",")) for pair in node.get("points").split()]
        assert len(points) == len(want)
        for point, target in zip(points, want):
            assert point == pytest.approx(target, abs=.00001)
    from poiesis.plotter import estimate
    assert result["estimate"] == estimate(exported, server.STATE.settings.plot_options()).to_dict()
    started = client.post("/api/plot", json={"scope": "all"})
    assert started.status_code == 200 and started.json()["warning"]
    job_id = started.json()["plot"]["simulation"]["id"]
    try:
        for _ in range(200):
            response = client.get(f"/api/plot/simulation/{job_id}")
            if response.status_code == 200:
                break
            time.sleep(.01)
        response.raise_for_status()
        segments = response.json()["segments"]
        tx, ty = result["travel"]
        for segment in segments:
            for x, y in (segment["from"], segment["to"]):
                # A motor half-step can round an edge position slightly negative.
                assert -.0004 <= x <= tx + .0004 and -.0004 <= y <= ty + .0004
        def crosses_gap(segment):
            (x0, y0), (x1, y1) = segment["from"], segment["to"]
            return max(abs(x0), abs(x1)) < .001 and min(y0, y1) <= 3 <= max(y0, y1)
        assert any(s["pen_up"] and crosses_gap(s) for s in segments)
        assert not any(not s["pen_up"] and crosses_gap(s) for s in segments)
    finally:
        if client.get("/api/status").json()["busy"]:
            client.post("/api/plot/stop")
        server.STATE.device._plot_thread.join(3)


def test_optimizer_lifts_across_a_clipped_excursion_and_joins_ordinary_nearby_paths(client):
    from poiesis.plotter import simulation_plan

    # The default optimizer joins endpoints within 0.006 in. Put the
    # ordinary strokes first to exercise a layer offset across drawings.
    edge = set_area(client, ((-1, 1), (1, 1), (1, 3), (-1, 3)))
    control = client.post("/api/areas", json={"name":"Inside", "u":3, "v":1, "w":1,
                                              "h":2, "units":"in"}).json()["areas"][-1]["id"]
    mark = import_svg(client, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 2">'
                      '<path d="M1 0L0 1 M0 1.004L1 2"/></svg>')
    client.put(f"/api/artwork/{mark}/area", json={"area":control}).raise_for_status()
    place(client, mark, fit_mode="stretch")
    crossing = import_svg(client, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2">'
                          '<path d="M2 0L1 1L0 1L0 1.004L1 1.004L2 2"/></svg>')
    client.put(f"/api/artwork/{crossing}/area", json={"area":edge}).raise_for_status()
    place(client, crossing, fit_mode="stretch")

    def gap_moves(segments, x):
        return [s.pen_up for s in segments
                if max(abs(s.start[0]-x), abs(s.end[0]-x)) < .001
                and min(s.start[1],s.end[1]) <= 2.002 <= max(s.start[1],s.end[1])]

    for scope, artwork in [("all", None), ("artwork", mark)]:
        planned = plan(client, scope, artwork).json()
        svg = client.get("/api/plot/svg").json()["svg"]
        trajectory = simulation_plan(svg, server.STATE.settings.plot_options())
        assert trajectory.report.to_dict() == planned["estimate"]
        assert gap_moves(trajectory.segments, 3) == [False], "adjoining ordinary strokes join"
        if scope == "all":
            assert gap_moves(trajectory.segments, 0) == [True], "the clipped excursion is pen-up"


def test_plotting_everything_covers_every_area(client):
    a1 = set_area(client)
    a2 = client.post("/api/areas", json={
        "name": "Second", "u": 6, "v": 6, "w": 2, "h": 1,
        "units": "in"}).json()["areas"][-1]["id"]
    first = import_svg(client, WIDE_SVG, "one.svg")
    second = import_svg(client, WIDE_SVG, "two.svg")
    client.put(f"/api/artwork/{first}/area", json={"area": a1})
    client.put(f"/api/artwork/{second}/area", json={"area": a2})

    p = plan(client).json()
    assert len(p["pieces"]) == 2
    assert {x["area_name"] for x in p["pieces"]} == {"Paper", "Second"}


def test_plotting_one_area_covers_only_that_one(client):
    a1 = set_area(client)
    a2 = client.post("/api/areas", json={
        "name": "Second", "u": 6, "v": 6, "w": 2, "h": 1,
        "units": "in"}).json()["areas"][-1]["id"]
    first = import_svg(client, WIDE_SVG, "one.svg")
    second = import_svg(client, WIDE_SVG, "two.svg")
    client.put(f"/api/artwork/{first}/area", json={"area": a1})
    client.put(f"/api/artwork/{second}/area", json={"area": a2})

    p = plan(client, scope="area", pid=a2).json()
    assert [x["area_name"] for x in p["pieces"]] == ["Second"]


def test_everything_becomes_one_job(client):
    a1 = set_area(client)
    a2 = client.post("/api/areas", json={
        "name": "Second", "u": 6, "v": 6, "w": 2, "h": 1,
        "units": "in"}).json()["areas"][-1]["id"]
    first = import_svg(client, WIDE_SVG, "one.svg")
    second = import_svg(client, WIDE_SVG, "two.svg")
    client.put(f"/api/artwork/{first}/area", json={"area": a1})
    client.put(f"/api/artwork/{second}/area", json={"area": a2})

    plan(client)
    svg = client.get("/api/plot/svg").json()["svg"]
    assert svg.count("<polyline") == len(plan(client).json()["polylines"])


def test_disabled_artwork_is_left_out(client):
    set_area(client)
    a = import_svg(client, WIDE_SVG, "one.svg")
    b = import_svg(client, WIDE_SVG, "two.svg")
    client.put(f"/api/artwork/{b}/enabled", json={"enabled": False})
    assert len(plan(client).json()["pieces"]) == 1


def test_a_plot_runs_to_completion(client):
    connect(client)
    set_area(client)
    import_svg(client)
    assert client.post("/api/plot", json={"scope": "all"}).status_code == 200
    for _ in range(400):
        st = client.get("/api/plot/status").json()
        if not st["busy"]:
            break
        time.sleep(0.05)
    assert st["plot"]["error"] is None
    assert st["plot"]["report"]["pen_lifts"] >= 1
    assert st["position"] == [0.0, 0.0]


def test_simulation_trajectory_is_read_only_and_frozen_to_the_job(client, monkeypatch):
    import threading
    from poiesis.plotter import PlotReport, SimulationPlan, SimulationSegment

    entered, release = threading.Event(), threading.Event()

    def paused_planner(svg, options):
        entered.set()
        assert release.wait(5)
        return SimulationPlan(PlotReport(time_estimate=100), (
            SimulationSegment(0, 25, (0, 0), (2, 1), True),
            SimulationSegment(25, 75, (2, 1), (6, 1), False),
            SimulationSegment(75, 100, (6, 1), (0, 0), True),
        ))

    monkeypatch.setattr("poiesis.plotter.simulation_plan", paused_planner)
    connect(client)
    set_area(client)
    aid = import_svg(client)
    assert client.get("/api/plot/simulation/unknown").status_code == 404
    started = client.post("/api/plot", json={"scope": "all"}).json()
    job = started["plot"]["simulation"]
    path = f"/api/plot/simulation/{job['id']}"
    try:
        assert entered.wait(2)
        assert job["phase"] == "planning" and not job["ready"]
        assert client.get(path).status_code == 409
        assert client.get("/api/plot/simulation/not-a-valid-job-id").status_code == 404
        release.set()
        for _ in range(100):
            status = client.get("/api/plot/status").json()
            if status["plot"]["simulation"]["ready"]:
                break
            time.sleep(.01)
        assert status["plot"]["simulation"]["ready"]
        # Fast polling must never include the large trajectory itself.
        assert "segments" not in status["plot"]["simulation"]
        project_path = server.STATE.project.path
        before = {p.relative_to(project_path): p.read_bytes()
                  for p in project_path.rglob("*") if p.is_file()}
        trajectory = client.get(path).json()
        assert trajectory["id"] == job["id"]
        assert trajectory["duration"] == 20
        assert trajectory["segments"][1]["t0"] == 5
        assert trajectory["segments"][1]["t1"] == 15
        assert client.get(path).json() == trajectory
        assert {p.relative_to(project_path): p.read_bytes()
                for p in project_path.rglob("*") if p.is_file()} == before
    finally:
        release.set()
        client.post("/api/plot/stop")
        server.STATE.device._plot_thread.join(2)

    stopped = client.get("/api/plot/status").json()
    assert stopped["position_known"]
    assert stopped["plot"]["simulation"]["phase"] == "stopped"
    assert client.get("/api/plot/status").json()["plot"]["simulation"] == stopped["plot"]["simulation"]
    # Editing the source or replacing last_plan cannot alter the completed job.
    client.delete(f"/api/artwork/{aid}")
    assert server.STATE.last_plan is None
    assert client.get(path).json() == trajectory


def test_a_plot_is_refused_without_a_connection(client):
    set_area(client)
    import_svg(client)
    assert client.post("/api/plot", json={"scope": "all"}).status_code == 409


def test_the_plotted_svg_is_travel_sized(client):
    set_area(client)
    import_svg(client)
    plan(client)
    assert 'width="11.81in"' in client.get("/api/plot/svg").json()["svg"]


def test_deleting_artwork_drops_the_plan_it_produced(client):
    """A stale plan would stay plottable after the artwork is gone."""
    connect(client)
    set_area(client)
    aid = import_svg(client)
    assert plan(client).status_code == 200
    assert client.get("/api/plot/svg").status_code == 200

    client.delete(f"/api/artwork/{aid}")

    assert server.STATE.last_plan is None
    assert client.get("/api/plot/svg").status_code != 200


def test_deleting_artwork_is_refused_during_a_plot(client):
    connect(client)
    set_area(client)
    aid = import_svg(client)
    client.post("/api/plot", json={"scope": "all"})

    r = client.delete(f"/api/artwork/{aid}")

    assert r.status_code == 409
    assert len(project(client)["artworks"]) == 1
    client.post("/api/plot/stop")


# --- settings ---------------------------------------------------------------

def test_settings_round_trip(client):
    s = client.get("/api/settings").json()
    assert s["speed_pendown"] == 25
    updated = client.put("/api/settings",
                         json={"speed_pendown": 40, "pen_pos_down": 20}).json()
    assert updated["speed_pendown"] == 40 and updated["pen_pos_down"] == 20


def test_stroke_width_is_saved_without_changing_plot_or_driving_motors(client, monkeypatch):
    set_area(client)
    import_svg(client)
    connect(client)
    initial = plan(client).json()["polylines"]
    monkeypatch.setattr(server.STATE.device, "refresh_settings",
                        lambda *args: pytest.fail("Stroke width must not drive the plotter"))
    assert client.get("/api/settings").json()["stroke_width_mm"] == 0.3
    response = client.put("/api/settings", json={"stroke_width_mm": 1.25})
    assert response.json()["stroke_width_mm"] == 1.25
    assert settings_mod.Settings.load().stroke_width_mm == 1.25
    assert "stroke_width_mm" not in server.STATE.settings.plot_options()
    assert plan(client).json()["polylines"] == initial


def test_settings_ignore_junk(client):
    before = client.get("/api/settings").json()
    after = client.put("/api/settings",
                       json={"nonsense": 1, "speed_penup": "not a number"}).json()
    assert after["speed_penup"] == before["speed_penup"]


def test_estimate_tracks_speed_setting(client):
    set_area(client)
    import_svg(client)
    client.put("/api/settings", json={"speed_pendown": 10, "speed_penup": 10})
    slow = plan(client).json()["estimate"]["time_estimate"]
    client.put("/api/settings", json={"speed_pendown": 90, "speed_penup": 90})
    fast = plan(client).json()["estimate"]["time_estimate"]
    assert slow > fast


def test_settings_changes_reach_a_connected_plotter(client, monkeypatch):
    """The settings route must push to the device, not just save to disk.

    Saving alone left the servo on whatever heights it got at connect time, so
    the pen-height fields appeared to do nothing until a reconnect.
    """
    connect(client)
    applied = []
    monkeypatch.setattr(
        server.STATE.device.backend, "apply_settings",
        lambda s: applied.append((s.pen_pos_up, s.pen_pos_down)),
    )
    client.put("/api/settings", json={"pen_pos_up": 70, "pen_pos_down": 25})
    assert applied == [(70, 25)]


def test_settings_are_not_pushed_while_disconnected(client, monkeypatch):
    applied = []
    monkeypatch.setattr(server.STATE.device.backend, "apply_settings",
                        lambda s: applied.append(s))
    assert client.put("/api/settings", json={"pen_pos_up": 70}).status_code == 200
    assert applied == []


def test_a_bigger_machine_does_not_rescale_existing_areas(client):
    """Paper does not grow because you told the app you own a bigger plotter."""
    aid = set_area(client)
    before = area_of(client, aid)["quad"]
    client.put("/api/settings", json={"model": 2})
    same_quad(area_of(client, aid)["quad"], before)


def test_a_model_change_invalidates_a_clipped_export(client):
    set_area(client, ((9, 1), (13, 1), (13, 2), (9, 2)))
    import_svg(client)
    assert not plan(client, estimate=False).json()["bounds"]["ok"]
    assert client.get("/api/plot/svg").status_code == 200
    client.put("/api/settings", json={"model": 4}).raise_for_status()
    assert client.get("/api/plot/svg").status_code == 400
    assert not plan(client, estimate=False).json()["polylines"]


def test_plot_handoff_rechecks_travel_before_any_motion(client, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    connect(client)
    set_area(client)
    import_svg(client)
    entered, release = Event(), Event()
    device = server.STATE.device
    start = device.start_plot
    def delayed_start(*args):
        entered.set()
        assert release.wait(4)
        return start(*args)
    monkeypatch.setattr(device, "start_plot", delayed_start)
    monkeypatch.setattr(device, "walk_home", lambda: pytest.fail("moved after travel changed"))
    with ThreadPoolExecutor(1) as pool:
        result = pool.submit(client.post, "/api/plot", json={"estimate": False})
        try:
            assert entered.wait(4)
            client.put("/api/settings", json={"model": 4}).raise_for_status()
        finally:
            release.set()
        assert result.result(4).status_code == 409
    assert not client.get("/api/status").json()["busy"]


def test_a_smaller_machine_says_which_areas_it_cannot_reach(client):
    set_area(client, ((10, 6), (16, 6), (16, 10), (10, 10)))
    client.put("/api/settings", json={"model": 2})           # A3, reaches it
    r = client.put("/api/settings", json={"model": 4})       # MiniKit, does not
    assert "Paper" in r.json()["unreachable_areas"]


# --- projects ---------------------------------------------------------------

def test_the_project_survives_a_restart(client, tmp_path, monkeypatch):
    parent = set_area(client)
    client.post("/api/areas", json={"name": "Panel", "parent": parent,
                                    "u": 0.25, "v": 0.2, "w": 0.5, "h": 0.6})
    import_svg(client)
    slug = project(client)["project"]["slug"]

    app = create_app(mock=True)                  # same projects dir
    with TestClient(app) as again:
        p = project(again)
        assert p["project"]["slug"] == slug
        assert [a["name"] for a in p["areas"]] == ["Paper", "Panel"]
        assert len(p["artworks"]) == 1
        assert p["areas"][1]["quad"][0] == pytest.approx([3.0, 1.8])


def test_projects_can_be_created_and_listed(client):
    set_area(client)
    client.post("/api/projects/new", json={"name": "Poster"})
    listing = client.get("/api/projects").json()
    assert {r["name"] for r in listing["projects"]} == {"Untitled", "Poster"}
    assert listing["current"] == "poster"


def test_a_new_project_starts_clean(client):
    set_area(client)
    import_svg(client)
    p = client.post("/api/projects/new", json={"name": "Poster"}).json()
    assert p["artworks"] == []
    assert p["areas"][0]["quad"] is None


def test_agent_can_ensure_a_project_without_switching_or_rewriting(client):
    active = project(client)
    active_file = store.projects_dir() / active["project"]["slug"] / store.PROJECT_FILE
    original = active_file.read_bytes(), active_file.stat().st_mtime_ns
    created = client.put("/api/projects/pen-study", json={"name": "Pen study"})
    assert created.status_code == 200
    assert created.json() == {"slug": "pen-study", "created": True}
    saved = store.open_project("pen-study")
    assert saved.name == "Pen study" and saved.area().name == "Paper"
    saved_file = saved.path / store.PROJECT_FILE
    stamp = saved_file.stat().st_mtime_ns
    retry = client.put("/api/projects/pen-study", json={"name": "Another name"})
    assert retry.json() == {"slug": "pen-study", "created": False}
    assert saved_file.stat().st_mtime_ns == stamp and store.open_project("pen-study").name == "Pen study"
    assert client.put("/api/projects/short-study").json() == {"slug": "short-study", "created": True}
    assert store.open_project("short-study").name == "short-study"
    assert project(client) == active and (active_file.read_bytes(), active_file.stat().st_mtime_ns) == original


def test_background_creation_preserves_occupied_paths_and_handles_failure(client, tmp_path, monkeypatch):
    foreign = store.projects_dir() / "occupied"
    foreign.mkdir()
    (foreign / "notes.txt").write_text("keep")
    linked = store.projects_dir() / "alias"
    linked.symlink_to(foreign, target_is_directory=True)
    assert client.put("/api/projects/occupied").status_code == 409
    assert client.put("/api/projects/alias").status_code == 409
    assert client.put("/api/projects/UPPER").status_code == 400
    assert (foreign / "notes.txt").read_text() == "keep" and linked.is_symlink()
    assert not (foreign / store.PROJECT_FILE).exists()

    def interrupted(*args):
        raise OSError("write failed")

    with monkeypatch.context() as fault:
        fault.setattr(store, "publish_new_file", interrupted)
        assert client.put("/api/projects/interrupted").status_code == 500
    assert not (store.projects_dir() / "interrupted").exists()
    assert not list(store.projects_dir().glob(".poiesis-new-*"))
    assert client.put("/api/projects/interrupted").json()["created"]


def test_switching_projects_brings_the_old_one_back(client):
    aid = set_area(client)
    first = project(client)["project"]["slug"]
    client.post("/api/projects/new", json={"name": "Other"})

    p = client.post("/api/projects/open", json={"slug": first}).json()
    assert p["areas"][0]["quad"] == [list(q) for q in QUAD]


def test_duplicating_a_project_copies_everything(client):
    set_area(client)
    import_svg(client)
    slug = project(client)["project"]["slug"]

    p = client.post("/api/projects/duplicate",
                    json={"slug": slug, "name": "Copy"}).json()
    assert p["project"]["name"] == "Copy"
    assert p["project"]["slug"] != slug
    assert len(p["artworks"]) == 1
    assert p["areas"][0]["quad"] == [list(q) for q in QUAD]


def test_editing_a_duplicate_leaves_the_original_alone(client):
    set_area(client)
    slug = project(client)["project"]["slug"]
    client.post("/api/projects/duplicate", json={"slug": slug, "name": "Copy"})
    client.post("/api/areas", json={"name": "Extra", "u": 0, "v": 0, "w": 1,
                                    "h": 1, "units": "in"})

    back = client.post("/api/projects/open", json={"slug": slug}).json()
    assert [a["name"] for a in back["areas"]] == ["Paper"]


def test_a_project_can_be_renamed(client):
    p = client.put("/api/project/name", json={"name": "Studio Poster"}).json()
    assert p["project"]["name"] == "Studio Poster"
    assert p["project"]["slug"] == "studio-poster"


def test_switching_projects_is_refused_during_a_plot(client):
    connect(client)
    set_area(client)
    import_svg(client)
    client.post("/api/plot", json={"scope": "all"})
    assert client.post("/api/projects/new", json={"name": "X"}).status_code == 409
    client.post("/api/plot/stop")


def test_a_pre_projects_calibration_becomes_the_first_area(tmp_path, monkeypatch):
    legacy = tmp_path / "calibration.json"
    legacy.write_text(json.dumps(
        {"tl": [8.0, 4.0], "tr": [8.5, 4.0], "br": [8.5, 4.5], "bl": [8.0, 4.5]}))
    monkeypatch.setattr(store, "PROJECTS_DIR", tmp_path / "projects")
    monkeypatch.setattr(server, "LEGACY_CORNERS_PATH", legacy)
    monkeypatch.setattr(settings_mod, "PROFILE_DIR", tmp_path)
    monkeypatch.setattr(settings_mod, "SETTINGS_PATH", tmp_path / "settings.json")

    with TestClient(create_app(mock=True)) as c:
        row = project(c)["areas"][0]
        assert row["name"] == "Paper"
        assert row["quad"] == [[8.0, 4.0], [8.5, 4.0], [8.5, 4.5], [8.0, 4.5]]


# --- static -----------------------------------------------------------------

def test_sample_stl_download(client):
    path = "/static/Poiesis-test-arch.stl"
    for response in (client.get(path), client.head(path)):
        assert response.status_code == 200
        assert response.headers["content-type"] == "model/stl"
        assert response.headers["content-disposition"] == 'attachment; filename="Poiesis-test-arch.stl"'
    from poiesis import cad_source
    assert cad_source.decode(client.get(path).content, "sample.stl").faces


def test_static_assets_must_be_revalidated(client):
    """A cached script looks identical to a UI change that never took effect."""
    static_dir = Path(server.__file__).resolve().parent / "static"
    served = ["/"] + [
        "/static/" + str(p.relative_to(static_dir))
        for p in sorted(static_dir.rglob("*"))
        if p.is_file() and not p.name.startswith(".")
    ]
    assert len(served) > 3, "every static file must be covered, not a fixed list"
    for path in served:
        r = client.get(path)
        assert r.status_code == 200, path
        assert "no-cache" in r.headers.get("cache-control", ""), path


# --- typing an area as a free quadrilateral ---------------------------------


def nest(c, parent, **kw):
    body = {"name": "Panel", "parent": parent,
            "u": 0.25, "v": 0.2, "w": 0.5, "h": 0.6}
    body.update(kw)
    return c.post("/api/areas", json=body).json()["areas"][-1]["id"]


def as_corners(quad):
    return {k: list(v) for k, v in zip(("tl", "tr", "br", "bl"), quad)}


def test_a_nested_area_can_be_typed_as_four_free_corners(client):
    parent = set_area(client)
    child = nest(client, parent)
    lean = ((0.3, 0.2), (0.8, 0.1), (0.9, 0.7), (0.2, 0.8))

    r = client.put(f"/api/areas/{child}/quad",
                   json={"corners": as_corners(lean), "units": "norm"})
    assert r.status_code == 200, r.text

    row = area_of(client, child)
    assert row["is_rect"] is False
    same_quad(row["uv"], lean)
    # QUAD is 8 x 4 from (1, 1), so uv maps by a plain scale here.
    same_quad(row["quad"], [(1 + 8 * u, 1 + 4 * v) for u, v in lean])


def test_a_nested_quad_accepts_positions_along_its_parents_physical_axes(client):
    parent = set_area(client)
    child = nest(client, parent)
    r = client.put(f"/api/areas/{child}/quad", json={
        "corners": as_corners(((0, 0), (2, 0), (2, 1), (.25, 1))), "units": "in"})
    assert r.status_code == 200, r.text
    same_quad(area_of(client, child)["uv"], ((0, 0), (.25, 0), (.25, .25), (.25/8, .25)))


def test_a_folded_quad_is_refused(client):
    parent = set_area(client)
    child = nest(client, parent)
    before = area_of(client, child)["quad"]
    # tr and br swapped, so two edges cross.
    r = client.put(f"/api/areas/{child}/quad", json={
        "corners": as_corners(((0.2, 0.2), (0.8, 0.8), (0.8, 0.2), (0.2, 0.8))),
        "units": "norm"})
    assert r.status_code == 400 and "convex" in r.json()["detail"]
    same_quad(area_of(client, child)["quad"], before)


def test_a_folded_quad_is_refused_on_a_top_level_area_too(client):
    """Typing is not capturing. A jogged area may be half-built, but four
    corners given at once have to make a usable shape - and the machine-space
    branch has to refuse the same things the nested one does."""
    aid = set_area(client)
    before = area_of(client, aid)["quad"]
    r = client.put(f"/api/areas/{aid}/quad", json={
        "corners": as_corners(((1, 1), (9, 5), (9, 1), (1, 5))), "units": "in"})
    assert r.status_code == 400 and "convex" in r.json()["detail"]
    same_quad(area_of(client, aid)["quad"], before)


def test_a_free_quad_child_follows_its_parent(client):
    parent = set_area(client)
    child = nest(client, parent)
    lean = ((0.3, 0.2), (0.8, 0.1), (0.9, 0.7), (0.2, 0.8))
    client.put(f"/api/areas/{child}/quad",
               json={"corners": as_corners(lean), "units": "norm"})

    # Keystone the parent; the child keeps its fractions and inherits the lean.
    set_area(client, ((1, 1), (9, 1), (10, 5), (0, 5)), aid=parent)
    row = area_of(client, child)
    same_quad(row["uv"], lean)
    assert row["is_rect"] is False


def test_a_top_level_area_can_be_typed_as_four_free_corners(client):
    aid = set_area(client)
    lean = ((1.0, 1.0), (9.0, 0.5), (9.5, 5.0), (0.5, 5.5))
    r = client.put(f"/api/areas/{aid}/quad",
                   json={"corners": as_corners(lean), "units": "in"})
    assert r.status_code == 200, r.text
    row = area_of(client, aid)
    same_quad(row["quad"], lean)
    assert row["is_rect"] is False


def test_a_top_level_area_keeps_its_tilt_across_a_reload(client):
    """The rect fields show a bounding box; typing one must not be the only way
    to save, or a tilted area would flatten the moment it was reopened."""
    aid = set_area(client)
    lean = ((1.0, 1.0), (9.0, 0.5), (9.5, 5.0), (0.5, 5.5))
    client.put(f"/api/areas/{aid}/quad",
               json={"corners": as_corners(lean), "units": "in"})

    assert client.post("/api/project/save", json={"name": "Tilted"}).status_code == 200
    slug = project(client)["project"]["slug"]
    assert client.post("/api/projects/new", json={"name": "Other"}).status_code == 200

    back = client.post("/api/projects/open", json={"slug": slug}).json()
    row = next(a for a in back["areas"] if a["id"] == aid)
    same_quad(row["quad"], lean)
    assert row["is_rect"] is False


def test_a_typed_quad_can_be_squared_up_again(client):
    parent = set_area(client)
    child = nest(client, parent)
    lean = ((0.3, 0.2), (0.8, 0.1), (0.9, 0.7), (0.2, 0.8))
    client.put(f"/api/areas/{child}/quad",
               json={"corners": as_corners(lean), "units": "norm"})
    assert client.post(f"/api/areas/{child}/rectify").status_code == 200

    row = area_of(client, child)
    assert row["is_rect"] is True
    assert row["rect"] == pytest.approx([0.2, 0.1, 0.7, 0.7])


def test_switch_device_without_restarting_or_changing_document(client, monkeypatch):
    from poiesis.device import RealBackend

    # Exercise the USB branch without opening a physical device.
    monkeypatch.setattr(RealBackend, "open", lambda self, settings: "test firmware")
    monkeypatch.setattr(RealBackend, "penup", lambda self: None)
    set_area(client)
    import_svg(client)
    original = project(client)
    assert client.get("/api/status").json()["target"] is None
    for target in ["simulator", "plotter", "simulator"]:
        result = client.post("/api/connect", json={"target": target})
        assert result.json()["target"] == target
        other = "plotter" if target == "simulator" else "simulator"
        assert client.post("/api/connect", json={"target": other}).status_code == 409
        assert client.post("/api/plot", json={"target": other, "estimate": False}).status_code == 409
        assert client.post("/api/disconnect").json()["target"] is None
    assert project(client) == original


def test_pen_recaptures_linked_region_without_mixing_old_and_new_corners(client):
    connect(client)
    paper = set_area(client, ((0, 0), (10, 0), (10, 7), (0, 7)))
    created = client.post('/api/areas', json=dict(parent=paper, name='Inset',
                          u=3, v=2, w=2, h=2, units='in')).json()
    region = created['project']['selected_area']
    original = area_of(client, region)['quad']

    def capture(which, x, y):
        client.post('/api/goto', json={'x': x, 'y': y}).raise_for_status()
        return client.post(f'/api/areas/{region}/corner', json={'which': which})

    for which, x, y in [('tl', 4, 2.8), ('bl', 1, 4.5), ('tr', 7, 2.8)]:
        result = capture(which, x, y)
        assert result.status_code == 200, result.text
        assert area_of(client, region)['quad'] == original
    before = project(client)
    assert capture('br', 4, 2.8).status_code == 400
    assert project(client) == before
    # Correct an earlier measurement before retrying the missing fourth one.
    assert capture('bl', 1.2, 4.5).status_code == 200
    assert area_of(client, region)['quad'] == original
    assert capture('br', 7, 5).status_code == 200
    row = area_of(client, region)
    assert row['parent'] == paper and row['coupled']
    for actual, expected in zip(row['quad'], [(4, 2.8), (7, 2.8), (7, 5), (1.2, 4.5)]):
        assert actual == pytest.approx(expected)


def test_script_group_delete_preserves_value_on_reevaluation(client):
    url = f"/api/projects/{project(client)['project']['slug']}/composition"

    def apply(**changes):
        revision = client.get(url).json()["revision"]
        response = client.post(url + "/apply", json={**changes, "base_revision": revision})
        assert response.is_success, response.text

    spec = {"python": 'p = panel("Controls")\nx = slider(p, "size", 7)'}
    apply(element_program=spec)
    group = project(client)["project"]["variables"]["groups"][0]
    # Invalid mixed selections must leave even their valid members intact.
    response = client.post("/api/contents/delete", json={"groups": [group["id"], "missing"]})
    assert not response.is_success
    assert project(client)["project"]["variables"]["groups"] == [group]
    assert client.post("/api/contents/delete", json={"groups": [group["id"]]}).is_success
    apply(element_program=spec)
    variables = project(client)["project"]["variables"]
    assert variables.get("groups", []) == []
    assert variables["definitions"][0]["value"] == 7
