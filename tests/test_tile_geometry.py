from math import cos, dist, radians, sin
from random import Random

import pytest

from poiesis.tile_geometry import (CROSS_ARM, adjust_network, fit_pose, plan_tiles, pose_quality,
                                   to_machine, to_world)


def test_grid_coverage_and_registration_under_rough_placements():
    bounds=(1.2,.3,20.2,12.3)
    w,h=12,8.5
    p=plan_tiles(bounds,(w,h),sheet=bounds)
    assert len(p["tiles"])==4
    assert [s["col"] for s in p["tiles"]]==[0,1,1,0]
    drawn=set()
    for i,s in enumerate(p["tiles"]):
        capture=s["capture"]
        assert drawn.issuperset(capture) and drawn.isdisjoint(s["draw"])
        drawn.update(s["draw"])
        if i:
            a,b,c=[p["marks"][k] for k in capture[:3]]
            assert abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))>.05
        if i==3:
            assert len(capture)>3  # checks an earlier row and the previous position
        local= [p["marks"][k] for k in s["marks"]]
        for x,y in local:
            assert bounds[0]+CROSS_ARM<=x<=bounds[2]-CROSS_ARM
            assert bounds[1]+CROSS_ARM<=y<=bounds[3]-CROSS_ARM
        x,y=s["origin"]
        samples=[(x+u,y+v) for u in (p["margin"],w-p["margin"]) for v in (p["margin"],h-p["margin"])]
        for rot in (-3,3):
            angle=radians(rot)
            for theta in range(0,360,30):
                # Compare in the relocated machine frame through independent arithmetic.
                cx=x+w/2+.35*cos(radians(theta))
                cy=y+h/2+.35*sin(radians(theta))
                for px,py in local+samples:
                    u=(px-cx)*cos(angle)+(py-cy)*sin(angle)+w/2
                    v=-(px-cx)*sin(angle)+(py-cy)*cos(angle)+h/2
                    assert CROSS_ARM<=u<=w-CROSS_ARM and CROSS_ARM<=v<=h-CROSS_ARM
    assert drawn==set(p["marks"])
    for i in range(51):
        for j in range(31):
            x=bounds[0]+i*(bounds[2]-bounds[0])/50
            y=bounds[1]+j*(bounds[3]-bounds[1])/30
            m=p["margin"]-1e-9
            assert any(m<=x-s["origin"][0]<=w-m and m<=y-s["origin"][1]<=h-m for s in p["tiles"])


def test_small_sheet_and_tolerance_limits():
    p=plan_tiles([2,2,3,3],(12,8),sheet=[2,2,3,3])
    assert len(p["tiles"])==1 and len(p["tiles"][0]["marks"])>=3
    with pytest.raises(ValueError,match="narrow"):
        plan_tiles([0,0,.2,10],(12,8),sheet=[0,0,.2,10])
    with pytest.raises(ValueError,match="little"):
        plan_tiles([0,0,2,2],(12,8),translation=8)


def test_rigid_fit_and_precision_are_distinct():
    actual={"x":10.2,"y":-1.3,"angle":-17.4}
    local=[(1,1),(7,1),(7,5),(1,5)]
    world=[to_world(actual,p) for p in local]
    fit=fit_pose(world,local)
    for k in actual:
        assert fit[k]==pytest.approx(actual[k])
    assert fit['max_error']<1e-10
    small=[to_world(actual,(1,1)),to_world(actual,(1.2,1)),to_world(actual,(1,1.2))]
    assert pose_quality(fit,small,(12,8),.01)>8*pose_quality(fit,world,(12,8),.01)
    with pytest.raises(ValueError,match="discrepancy"):
        pose_quality({**fit,"max_error":.1},world,(12,8),.01,.03)


def test_loop_closure_uses_every_station_and_preserves_first_frame():
    p=plan_tiles([1,2,37,23],(12,8))
    rng=Random(134)
    obs={}
    sequential={}
    for i,tile in enumerate(p["tiles"]):
        x,y=tile["origin"]
        pose={"x":x+(rng.uniform(-.3,.3) if i else 0),
              "y":y+(rng.uniform(-.3,.3) if i else 0),"angle":rng.uniform(-3,3) if i else 0}
        measures={}
        for k in tile["marks"]:
            mx,my=to_machine(pose,p["marks"][k])
            measures[k]=mx+rng.gauss(0,.007), my+rng.gauss(0,.007)
        obs[tile["id"]]=measures
        seen=tile["capture"]
        estimate=fit_pose([sequential[k] for k in seen],[measures[k] for k in seen]) if i else pose
        for k,m in measures.items():
            sequential.setdefault(k,to_world(estimate,m))
    adjusted=adjust_network(p,obs,tolerance=.04)
    rms=lambda a: (sum(dist(a[k],xy)**2 for k,xy in p["marks"].items())/len(a))**.5
    assert rms(adjusted)<rms(sequential)
    bad=p["tiles"][-1]
    obs[bad["id"]][bad["capture"][0]]=(0,0)
    with pytest.raises(ValueError):
        adjust_network(p,obs,tolerance=.04)


def test_failed_loop_closure_revisits_only_measurements_then_starts_drawing():
    from copy import deepcopy
    from poiesis import tiled_plot as tp

    job = plan_tiles([1,.3,19,12.3],(12,8.5))
    tiles = job["tiles"]
    marks = deepcopy(job["marks"])
    original = {t["id"]:{k:to_machine(tp.nominal(t),marks[k]) for k in t["marks"]} for t in tiles}
    observed = deepcopy(original)
    shared = next(k for k in marks if all(k in t["marks"] for t in tiles))
    x,y = observed["T2"][shared]
    observed["T2"][shared] = [x+.14,y-.10]
    job.update(index=3,phase="survey",stage="complete",captures={},observations=observed,
               survey_measurements=observed["T4"],route=list(range(4)),error_limit=.014)
    paths = [[(1,.3),(19,12.3)],[(19,.3),(1,12.3)]]
    tp.next_station(job,paths)
    assert (job["phase"],job["index"],job["stage"]) == ("survey",1,"align")
    assert job["observations"]["T1"] == original["T1"]
    assert job["survey_recheck"]["mark"] == shared
    assert job["survey_recheck"]["station"] == "T2" and job["survey_recheck"]["attempt"] == 1
    assert job["survey_quality"]["max_error_mm"] > job["survey_quality"]["limit_mm"]
    assert 0 < job["survey_quality"]["rms_error_mm"] < job["survey_quality"]["max_error_mm"]
    assert job["survey_measurements"] is None
    assert tp.mark_paths(job) == []
    assert tp.required(job) == tiles[1]["marks"]
    # Capture from a different physical placement. The whole old station is
    # replaced together; coordinates sampled from two machine poses never mix.
    x,y = tiles[1]["origin"]
    actual = {"x":x+.12,"y":y-.21,"angle":1.8}
    for k in tp.required(job):
        job["captures"][k] = to_machine(actual,marks[k])
        assert tp.compute(job,paths) == []
    assert job["stage"] == "complete"
    tp.next_station(job,paths)
    assert job["phase"] == "draw" and job["stage"] == "align"
    assert job["survey_recheck"] is None and job["survey_quality"]["max_error_mm"] < 1e-7
    assert job["observations"]["T1"] == original["T1"]
    assert job["observations"]["T4"] == original["T4"]
    for k in marks:
        assert job["marks"][k] == pytest.approx(marks[k],abs=1e-8)


def test_repeat_disagreement_checks_another_observer_of_the_same_mark():
    from poiesis import tiled_plot as tp

    job = plan_tiles([1,.3,19,12.3],(12,8.5))
    tiles = job["tiles"]
    obs = {t["id"]:{k:to_machine(tp.nominal(t),job["marks"][k]) for k in t["marks"]} for t in tiles}
    shared = next(k for k in job["marks"] if all(k in t["marks"] for t in tiles))
    x,y = obs["T2"][shared]
    obs["T2"][shared] = [x-.22,y+.08]
    job.update(index=3,phase="survey",stage="complete",observations=obs,survey_measurements=obs["T4"],
               captures={},route=list(range(4)),error_limit=.014)
    paths = [[(1,.3),(19,12.3)]]
    tp.next_station(job,paths)
    first = tp.tile(job)["id"]
    job["captures"] = dict(obs[first])
    assert tp.compute(job,paths) == [] and job["stage"] == "complete"
    tp.next_station(job,paths)
    assert job["survey_recheck"]["station"] not in (first,"T1")
    assert job["survey_recheck"]["mark"] == shared and tp.mark_paths(job) == []


def test_sparse_survey_keeps_only_connected_bridges_and_reuses_marks():
    from poiesis.tile_geometry import prune_survey

    plan = plan_tiles([0,0,38,24],(12,8.5))
    lookup = {(t["row"],t["col"]):i for i,t in enumerate(plan["tiles"])}
    ends = [lookup[(0,3)],lookup[(0,0)]]
    sparse, route = prune_survey(plan,ends)
    assert [(t["row"],t["col"]) for t in sparse["tiles"]] == [(0,0),(0,1),(0,2),(0,3)]
    assert [sparse["tiles"][i]["origin"] for i in route] == [plan["tiles"][i]["origin"] for i in ends]
    assert len(sparse["marks"]) < len(plan["marks"])
    assert sum(len(t["draw"]) for t in sparse["tiles"]) == len(sparse["marks"])
    survey_bridge = sparse["tiles"][1]
    for key in survey_bridge["marks"]:
        assert any(key in t["marks"] for t in sparse["tiles"] if t is not survey_bridge)
    known = set()
    for i,t in enumerate(sparse["tiles"]):
        assert set(t["draw"]).isdisjoint(known) and set(t["capture"]) <= known
        if i:
            a,b,c = [sparse["marks"][k] for k in t["capture"][:3]]
            assert abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])) > .01
        known.update(t["draw"])
    assert known == set(sparse["marks"])


def test_dense_grid_keeps_serpentine_and_sparse_loop_has_an_independent_check():
    from poiesis.tile_geometry import prune_survey

    dense = plan_tiles([1,.3,19,12.3],(12,8.5))
    assert len(dense["tiles"])==4
    assert prune_survey(dense,[0,1,2,3]) == (dense,[0,1,2,3])
    plan = plan_tiles([0,0,38,24],(12,8.5))
    lookup = {(t["row"],t["col"]):i for i,t in enumerate(plan["tiles"])}
    required = [lookup[cell] for cell in ((0,1),(0,2),(1,2))]
    sparse, _ = prune_survey(plan,required)
    kept = {(t["row"],t["col"]) for t in sparse["tiles"]}
    assert kept == {(0,1),(0,2),(1,2),(1,1)}
    assert len(sparse["tiles"][-1]["capture"])>=5
    assert prune_survey(plan,required)[0] == sparse
    single, route = prune_survey(plan,[lookup[(2,1)]])
    assert route == [0] and len(single["tiles"])==1 and len(single["marks"])==4
    assert set(single["tiles"][0]["draw"]) == set(single["marks"])
    assert not single["tiles"][0]["capture"]


def test_sparse_orders_can_register_every_station_without_using_a_future_mark():
    from poiesis.tile_geometry import prune_survey

    plan = plan_tiles((0,0,46,36),(12,8.5))
    rng = Random(33)
    for _ in range(30):
        needed = rng.sample(range(len(plan["tiles"])), rng.randint(1,len(plan["tiles"])))
        sparse, draw = prune_survey(plan,needed)
        seen = set()
        for i,t in enumerate(sparse["tiles"]):
            assert set(t["capture"]) <= seen and set(t["draw"]).isdisjoint(seen)
            if i:
                assert any(abs(t["row"]-p["row"])+abs(t["col"]-p["col"]) == 1 for p in sparse["tiles"][:i])
                a,b,c = [sparse["marks"][k] for k in t["capture"][:3]]
                assert abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])) > .01
            seen.update(t["draw"])
        assert seen == set(sparse["marks"])
        assert [plan["tiles"][i]["origin"] for i in needed] == [sparse["tiles"][i]["origin"] for i in draw]
