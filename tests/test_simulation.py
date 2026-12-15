"""Independent geometry/clock oracles for replay; no plotter or saved projects."""
import math
import threading

import pytest

from poiesis.device import AxiDrawSession
from poiesis.plotter import (
    PlotReport, SimulationPlan, SimulationSegment, estimate, simulation_plan, to_svg,
)
from poiesis.settings import Settings
from poiesis.simulation import SimulationJob


def test_planned_segments_follow_reordering_and_lift_between_paths():
    svg = to_svg([[(7, 5), (8, 5)], [(1, 1), (2, 1)]])
    original = simulation_plan(svg, {"reordering": 0})
    reordered = simulation_plan(svg, {"reordering": 2})
    ink = lambda plan: [s for s in plan.segments if not s.pen_up and s.start != s.end]
    assert ink(original)[0].start == pytest.approx((7, 5))
    assert ink(reordered)[0].start == pytest.approx((1, 1))
    assert ink(reordered)[-1].end == pytest.approx((8, 5))
    # No ink crosses from one line to the other; planned pen travel does.
    assert all((s.start[1] == pytest.approx(1) and s.end[1] == pytest.approx(1))
               or (s.start[1] == pytest.approx(5) and s.end[1] == pytest.approx(5))
               for s in ink(reordered))
    assert any(s.pen_up and s.start != s.end for s in reordered.segments)
    assert any(s.start == s.end for s in reordered.segments)
    assert reordered.segments[-1].end == (0, 0)
    assert reordered.segments[-1].pen_up


def test_captured_timing_and_distances_match_separate_driver_estimate():
    svg = to_svg([[(1, 1), (4, 1), (4, 3)], [(6, 5), (7, 5)]])
    options = {"speed_pendown": 10, "speed_penup": 75, "pen_delay_down": 200}
    plan = simulation_plan(svg, options)
    report = estimate(svg, options)
    assert plan.segments[0].t0 == 0
    assert all(a.t1 == pytest.approx(b.t0) for a, b in zip(plan.segments, plan.segments[1:]))
    assert plan.segments[-1].t1 == pytest.approx(report.time_estimate)
    down = sum(math.dist(s.start, s.end) for s in plan.segments if not s.pen_up)
    total = sum(math.dist(s.start, s.end) for s in plan.segments)
    assert down * .0254 == pytest.approx(report.distance_pendown)
    assert total * .0254 == pytest.approx(report.distance_total)


def known_plan():
    # Physical 100 seconds, replayed in20: travel, ink, lift/home.
    return SimulationPlan(PlotReport(time_estimate=100), (
        SimulationSegment(0, 25, (0, 0), (2, 1), True),
        SimulationSegment(25, 75, (2, 1), (6, 1), False),
        SimulationSegment(75, 100, (6, 1), (0, 0), True),
    ))


def test_accelerated_clock_interpolates_and_freezes_exactly_on_stop():
    now = [10.0]
    job = SimulationJob(clock=lambda: now[0])
    assert job.snapshot()["phase"] == "planning"
    assert not job.snapshot()["ready"]
    job.begin(known_plan())
    assert job.snapshot()["elapsed"] == 0
    assert job.snapshot()["position"] == [0, 0]
    now[0] += 10
    halfway = job.snapshot()
    assert halfway["duration"] == 20
    assert halfway["planned_duration"] == 100
    assert halfway["position"] == [4, 1]
    assert not halfway["pen_up"]
    job.stop()
    stopped = job.snapshot()
    now[0] += 1000
    job.finish()                  # worker completion cannot erase a stop
    assert job.snapshot() == stopped
    assert stopped["phase"] == "stopped"
    assert stopped["elapsed"] == 10
    assert stopped["position"] == halfway["position"]
    assert stopped["pen_up"]
    assert job.trajectory()["segments"][1]["t0"] == 5
    assert job.trajectory()["segments"][1]["t1"] == 15


def test_error_raises_pen_without_advancing_frozen_ink():
    now = [0.0]
    job = SimulationJob(clock=lambda: now[0])
    job.begin(known_plan())
    now[0] = 10
    before = job.snapshot()
    assert not before["pen_up"]
    job.fail()
    now[0] = 100
    failed = job.snapshot()
    assert failed["phase"] == "error"
    assert failed["pen_up"]
    assert failed["elapsed"] == before["elapsed"]
    assert failed["position"] == before["position"]


def test_stop_while_planning_stays_blank_and_new_job_has_new_identity():
    stopped = SimulationJob()
    stopped.stop()
    stopped.begin(known_plan())
    assert stopped.snapshot()["phase"] == "stopped"
    assert stopped.snapshot()["ready"]
    assert stopped.snapshot()["elapsed"] == 0
    assert stopped.snapshot()["position"] == [0, 0]
    fresh = SimulationJob()
    assert fresh.id != stopped.id
    assert fresh.snapshot()["phase"] == "planning"
    assert fresh.trajectory() is None


def test_completed_clock_stays_at_end_and_trajectory_is_independent_copy():
    now = [0.0]
    job = SimulationJob(clock=lambda: now[0])
    job.begin(known_plan())
    job.finish()
    final = job.snapshot()
    now[0] += 100
    assert job.snapshot() == final
    assert final["phase"] == "completed"
    assert final["elapsed"] == final["duration"] == 20
    assert final["position"] == [0, 0]
    assert final["pen_up"]
    edited = job.trajectory()
    edited["segments"][0]["to"][0] = 999
    assert job.trajectory()["segments"][0]["to"] == [2, 1]


def test_mock_stop_retains_position_and_restart_gets_blank_job(monkeypatch):
    entered, release = threading.Event(), threading.Event()

    def delayed_plan(svg, settings):
        entered.set()
        assert release.wait(2)
        return known_plan()

    monkeypatch.setattr("poiesis.plotter.simulation_plan", delayed_plan)
    dev = AxiDrawSession(mock=True, settings=Settings())
    dev.connect()
    first = dev.start_plot("not needed by fixture")["plot"]["simulation"]
    assert entered.wait(2)
    assert first["phase"] == "planning"
    assert dev.simulation_trajectory(first["id"]) is None
    dev.stop_plot()
    release.set()
    dev._plot_thread.join(2)
    assert not dev.plot.running
    assert dev.position_known
    stopped = dev.status()["plot"]["simulation"]
    assert stopped["phase"] == "stopped"
    assert stopped["elapsed"] == 0
    assert stopped["position"] == [0, 0]
    next_job = dev.start_plot("not needed by fixture")["plot"]["simulation"]
    try:
        assert next_job["id"] != first["id"]
        with pytest.raises(KeyError):
            dev.simulation_trajectory(first["id"])
    finally:
        dev.stop_plot()
        dev._plot_thread.join(2)


def test_physical_status_never_claims_simulated_telemetry():
    # Constructing a session does not connect or touch the device.
    dev = AxiDrawSession(mock=False, settings=Settings())
    assert dev.status()["plot"]["simulation"] is None
    with pytest.raises(KeyError):
        dev.simulation_trajectory("anything")


def test_long_job_waits_for_view_and_limits_acceleration():
    now = [5.0]
    job = SimulationJob(clock=lambda: now[0], wait_for_view=True)
    job.begin(SimulationPlan(PlotReport(time_estimate=2880), ()))
    now[0] += 21
    assert job.snapshot()["phase"] == "waiting"
    assert job.snapshot()["elapsed"] == 0
    assert job.snapshot()["duration"] == 360
    job.start_playback()
    now[0] += 1
    job.start_playback()
    assert job.snapshot()["elapsed"] == 1
