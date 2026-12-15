"""A clock for replaying an immutable planner trajectory; never drives hardware."""
from __future__ import annotations

from bisect import bisect_right
import threading
import time
from typing import Callable, Optional
from uuid import uuid4

from .plotter import SimulationPlan


class SimulationJob:
    def __init__(self, max_duration: float = 20.0,
                 clock: Callable[[], float] = time.monotonic, *, wait_for_view=False):
        self.id = uuid4().hex
        self._clock = clock
        self._lock = threading.RLock()
        self._plan: Optional[SimulationPlan] = None
        self._ends = ()
        self._max_duration = max_duration
        self._wait_for_view = wait_for_view
        self._released = threading.Event()
        self._started = 0.0
        self._elapsed = 0.0
        self._duration = 0.0
        self._scale = 1.0
        self._phase = "planning"

    def begin(self, plan: SimulationPlan) -> None:
        with self._lock:
            self._plan = plan
            planned_duration = plan.report.time_estimate
            self._duration = max(planned_duration / 8, min(planned_duration, self._max_duration))
            self._scale = self._duration / planned_duration if planned_duration else 1.0
            self._ends = tuple(s.t1 * self._scale for s in plan.segments)
            # A stop requested while the planner was busy must not be lost.
            if self._phase == "planning":
                self._phase = "waiting"
                if not self._wait_for_view:
                    self.start_playback()

    def start_playback(self):
        with self._lock:
            if self._phase == "waiting":
                self._started = self._clock()
                self._phase = "running"
                self._released.set()

    def wait_for_playback(self):
        # A closed browser must not leave the simulator busy indefinitely.
        if not self._released.wait(120):
            with self._lock:
                if self._phase == "waiting":
                    raise TimeoutError("The browser did not start playback. Start the simulation again.")

    def _elapsed_now(self) -> float:
        if self._phase == "running":
            return min(self._duration, max(0.0, self._clock() - self._started))
        return self._elapsed

    def stop(self) -> None:
        with self._lock:
            if self._phase in ("planning", "waiting", "running"):
                self._elapsed = self._elapsed_now()
                self._phase = "stopped"
                self._released.set()

    def finish(self) -> None:
        with self._lock:
            if self._phase == "running":
                self._elapsed = self._duration
                self._phase = "completed"

    def fail(self) -> None:
        with self._lock:
            self._elapsed = self._elapsed_now()
            self._phase = "error"

    def snapshot(self) -> dict:
        with self._lock:
            elapsed = self._elapsed_now()
            position, pen_up = [0.0, 0.0], True
            if self._plan and self._plan.segments:
                index = bisect_right(self._ends, elapsed)
                if index == len(self._ends):
                    segment = self._plan.segments[-1]
                    position, pen_up = list(segment.end), segment.pen_up
                elif elapsed > 0:
                    segment = self._plan.segments[index]
                    start, end = segment.t0 * self._scale, segment.t1 * self._scale
                    fraction = max(0.0, min(1.0, (elapsed - start) / (end - start))) if end > start else 1.0
                    position = [a + (b - a) * fraction for a, b in zip(segment.start, segment.end)]
                    pen_up = segment.pen_up
            # Stopping/error raises the virtual pen at the frozen location;
            # it does not advance the trajectory or draw another segment.
            if self._phase in ("stopped", "error"):
                pen_up = True
            return {
                "id": self.id,
                "phase": self._phase,
                "ready": self._plan is not None,
                "elapsed": elapsed,
                "duration": self._duration,
                "planned_duration": self._plan.report.time_estimate if self._plan else 0.0,
                "position": position,
                "pen_up": pen_up,
            }

    def trajectory(self) -> Optional[dict]:
        with self._lock:
            if self._plan is None:
                return None
            return {
                "id": self.id,
                "duration": self._duration,
                "planned_duration": self._plan.report.time_estimate,
                "segments": [
                    {"t0": s.t0 * self._scale, "t1": s.t1 * self._scale,
                     "from": list(s.start), "to": list(s.end), "pen_up": s.pen_up}
                    for s in self._plan.segments
                ],
            }
