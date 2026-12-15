"""The only thing in Poiesis that talks to the plotter.

pyaxidraw is blocking and a USB session must not be entered twice, so this is a
single object guarded by a lock. The state machine lives here - in particular
the rule that a motors-off cycle invalidates the tracked position.

That rule is not defensiveness for its own sake. The AxiDraw has no encoders:
the EBB counts the steps it commanded and nothing else, so if the carriage is
moved while the motors are off, *nothing observable changes*. The software
cannot tell. Rather than guess, we mark the position unknown and refuse to move
until the user re-establishes it against the home hard stop.
"""
from __future__ import annotations

import logging
import secrets
import threading
import time
from dataclasses import dataclass, replace
from typing import Callable, Dict, List, Optional, Tuple

from .plotter import PlotReport, apply_settings, make_axidraw, quiet
from .settings import MODELS, Settings
from .simulation import SimulationJob


class DeviceError(RuntimeError):
    """Something the user needs to be told about, not a bug."""


class PlotInterrupted(DeviceError):
    """pyaxidraw can return normally after a button press or USB loss."""

    def __init__(self, code):
        self.code = abs(code)
        reason = {101: "Could not connect to the AxiDraw", 102: "Paused at the AxiDraw",
                  103: "Plot interrupted", 104: "Lost USB connection to the AxiDraw"}
        super().__init__(reason.get(self.code, f"AxiDraw stopped (code {self.code})"))


# --- backends ---------------------------------------------------------------


class Backend:
    """Low-level operations. Two implementations: real hardware and a mock."""

    is_mock = False
    holds_idle_motors = True
    interactive_available = True

    def open(self, settings: Settings) -> str: raise NotImplementedError
    def close(self) -> None: raise NotImplementedError
    def apply_settings(self, settings: Settings) -> None: raise NotImplementedError
    def moveto(self, x: float, y: float) -> None: raise NotImplementedError
    def penup(self) -> None: raise NotImplementedError
    def pendown(self) -> None: raise NotImplementedError
    def set_motors(self, on: bool) -> None: raise NotImplementedError
    def turtle_pos(self) -> Tuple[float, float]: raise NotImplementedError
    def prepare_plot(self, wait_for_view: bool) -> None: raise NotImplementedError
    def run_plot(self, svg: str, settings: Settings) -> PlotReport: raise NotImplementedError
    def request_stop(self) -> bool: raise NotImplementedError
    def walk_home_by_steps(self, settings: Settings) -> None: raise NotImplementedError


class RealBackend(Backend):
    def __init__(self) -> None:
        self._ad = None
        self._stop = threading.Event()
        self.messages: List[str] = []

    @property
    def interactive_available(self) -> bool:
        return self._ad is not None

    def open(self, settings: Settings) -> str:
        self.messages.clear()
        ad, _ = make_axidraw(self.messages)
        ad.interactive()
        ad.options.units = 0            # 0 = inches (an int enum, not a string)
        ad.options.model = settings.model
        if settings.port:
            ad.options.port = settings.port
        with quiet():
            ok = ad.connect()
        if not ok:
            raise DeviceError(
                "could not connect to an AxiDraw. Check the USB cable and that "
                "no other program (Inkscape, the CLI) is holding the port."
            )
        self._ad = ad
        self._apply_pen_settings(settings)
        return str(getattr(ad, "fw_version_string", "") or "unknown")

    def apply_settings(self, settings: Settings) -> None:
        """Push changed settings to a live interactive session.

        pyaxidraw's update() re-sends the servo positions and rates to the EBB
        every time (pen_handling.servo_init), so pen geometry does take effect
        without reconnecting - but only if something actually calls it. Model
        goes along for the ride because update_options() recomputes the travel
        bounds from it.
        """
        self._apply_pen_settings(settings)

    def _apply_pen_settings(self, settings: Settings) -> None:
        if self._ad is None:
            return
        self._ad.options.model = settings.model
        for k in ("speed_pendown", "speed_penup", "accel", "pen_pos_up",
                  "pen_pos_down", "pen_rate_raise", "pen_rate_lower"):
            setattr(self._ad.options, k, getattr(settings, k))
        with quiet():
            self._ad.update()

    def close(self) -> None:
        if self._ad is not None:
            try:
                with quiet():
                    self._ad.disconnect()
            except Exception:
                pass
            self._ad = None

    def _require(self):
        if self._ad is None:
            raise DeviceError("not connected")
        return self._ad

    def moveto(self, x: float, y: float) -> None:
        ad = self._require()
        with quiet():
            ad.moveto(x, y)
            self._check_run(ad)

    def penup(self) -> None:
        ad = self._require()
        with quiet():
            ad.penup()
            self._check_run(ad)

    def pendown(self) -> None:
        ad = self._require()
        with quiet():
            ad.pendown()
            self._check_run(ad)

    def set_motors(self, on: bool) -> None:
        ad = self._require()
        with quiet():
            # EM,1,1 enables both axes at default microstepping; EM,0,0 releases.
            ad.usb_command("EM,1,1\r" if on else "EM,0,0\r")

    def turtle_pos(self) -> Tuple[float, float]:
        pos = self._require().turtle_pos()
        return (float(pos[0]), float(pos[1]))

    def prepare_plot(self, wait_for_view: bool = False) -> None:
        self._stop.clear()

    @staticmethod
    def _check_run(ad) -> None:
        code = ad.plot_status.stopped or ad.errors.code
        if code:
            raise PlotInterrupted(code)

    def run_plot(self, svg: str, settings: Settings) -> PlotReport:
        from .plotter import _read_report

        # Release the interactive session first. Plot mode opens its own USB
        # connection, and the EBB serves one at a time: holding both would mean
        # the plot cannot claim the port.
        self.close()

        ad, _ = make_axidraw(self.messages)
        # plot_run creates its SDK pause event after parsing the SVG. Include
        # our job's event in the driver's poll so Stop works during setup too.
        sdk_pause = ad.receive_pause_request
        ad.receive_pause_request = lambda: self._stop.is_set() or sdk_pause()
        try:
            with quiet():
                ad.plot_setup(svg)
                apply_settings(ad, settings.plot_options())
                ad.options.report_time = True
                if settings.port:
                    ad.options.port = settings.port
                if self._stop.is_set():
                    raise PlotInterrupted(103)
                ad.plot_run()
                self._check_run(ad)
            return _read_report(ad)
        finally:
            # Re-enter interactive so jogging works again afterwards. This also
            # re-zeroes pyaxidraw's turtle, which is correct after a completed
            # plot because the machine parks at home.
            try:
                self.open(settings)
            except Exception as exc:                       # noqa: BLE001
                self.close()
                self.messages.append(f"could not resume interactive control: {exc}")

    def walk_home_by_steps(self, settings: Settings) -> None:
        """Walk to home using the EBB's own step counters.

        After a stopped plot the motors are still on, so the EBB still knows
        where the carriage is - it counted every step it commanded - even
        though our interactive session does not. Plot mode's manual walk_home
        reads those counters (ebb_motion.query_steps) and walks back, needing
        nothing from our tracking.

        This is *not* a way around a motors-off cycle. Once the motors have
        been released the counters describe a carriage that may since have been
        pushed, and there is still nothing observable to read.
        """
        self.close()
        ad, _ = make_axidraw(self.messages)
        try:
            with quiet():
                ad.plot_setup()
                ad.options.mode = "manual"
                ad.options.manual_cmd = "walk_home"
                ad.options.model = settings.model
                if settings.port:
                    ad.options.port = settings.port
                ad.plot_run()
                self._check_run(ad)
        finally:
            try:
                self.open(settings)
            except Exception as exc:                       # noqa: BLE001
                self.close()
                self.messages.append(f"could not resume interactive control: {exc}")

    def request_stop(self) -> bool:
        self._stop.set()
        return True


class MockBackend(Backend):
    """A simulated plotter, so the whole app works with nothing plugged in."""

    is_mock = True
    SPEED_IN_S = 6.0

    def __init__(self) -> None:
        self._pos = (0.0, 0.0)
        self._stop = threading.Event()
        self.simulation: Optional[SimulationJob] = None

    def open(self, settings: Settings) -> str:
        self._pos = (0.0, 0.0)
        return "mock 0.0"

    def close(self) -> None:
        pass

    def apply_settings(self, settings: Settings) -> None:
        pass

    def moveto(self, x: float, y: float) -> None:
        self._pos = (x, y)

    def penup(self) -> None: pass
    def pendown(self) -> None: pass
    def set_motors(self, on: bool) -> None: pass

    def turtle_pos(self) -> Tuple[float, float]:
        return self._pos

    def run_plot(self, svg: str, settings: Settings) -> PlotReport:
        from .plotter import simulation_plan

        job = self.simulation or self.prepare_simulation()
        try:
            plan = simulation_plan(svg, settings.plot_options())
            job.begin(plan)
            job.wait_for_playback()
            snapshot = job.snapshot()
            if snapshot["phase"] == "running" and not self._stop.wait(max(0.0, snapshot["duration"] - snapshot["elapsed"])):
                job.finish()
            self._pos = tuple(job.snapshot()["position"])
            return plan.report
        except Exception:
            job.fail()
            raise

    def prepare_simulation(self, wait_for_view=False) -> SimulationJob:
        # Reset before the worker starts so an immediate stop cannot be
        # discarded by a later Event.clear() in that worker.
        self._stop.clear()
        self.simulation = SimulationJob(wait_for_view=wait_for_view)
        return self.simulation

    def prepare_plot(self, wait_for_view: bool = False) -> None:
        self.prepare_simulation(wait_for_view)

    def walk_home_by_steps(self, settings: Settings) -> None:
        self._pos = (0.0, 0.0)

    def request_stop(self) -> bool:
        if self.simulation:
            self.simulation.stop()
        self._stop.set()
        return True


# --- the session ------------------------------------------------------------


@dataclass
class PlotState:
    running: bool = False
    stopped: bool = False
    error: Optional[str] = None
    started_at: float = 0.0
    finished_at: float = 0.0
    report: Optional[Dict] = None
    estimate: Optional[Dict] = None
    owner_id: Optional[str] = None
    tile_context: Optional[Dict] = None

    def to_dict(self) -> Dict:
        d = {
            "running": self.running,
            "stopped": self.stopped,
            "error": self.error,
            "report": self.report,
            "estimate": self.estimate,
            "elapsed": ((self.finished_at or time.monotonic()) - self.started_at)
                       if self.started_at else 0.0,
        }
        if self.tile_context:
            d.update(self.tile_context, tile_job_id=self.owner_id)
        return d


class AxiDrawSession:
    def __init__(self, mock: bool = False, settings: Optional[Settings] = None) -> None:
        self.settings = settings or Settings.load()
        self.backend: Backend = MockBackend() if mock else RealBackend()
        self.default_mock = mock
        self.mock = mock
        self._lock = threading.RLock()

        self.connected = False
        self.pen_is_up = True
        self.motors_on = False
        self.position_known = False
        # A persisted measurement from a previous Studio process must not
        # match a freshly connected machine. Remain a JSON-safe integer.
        self.reference_epoch = secrets.randbits(48)
        self.position: Tuple[float, float] = (0.0, 0.0)
        self.firmware = ""
        self._last_known_position: Tuple[float, float] = (0.0, 0.0)
        self._known_at_release = False
        self._steps_valid = False

        self.plot = PlotState()
        self._plot_thread: Optional[threading.Thread] = None

    # --- guards ---

    def _require_ready(self) -> None:
        if not self.connected:
            raise DeviceError("not connected")
        if self.plot.running:
            raise DeviceError("a plot is running")
        if not self.position_known:
            raise DeviceError(
                "position unknown - the motors were switched off, so the carriage "
                "may have been moved. Return it to the home corner and use RESET TO HOME."
            )

    def _require_reference(self, target, epoch, travel) -> None:
        if target and self.target != target:
            raise DeviceError("The connected device changed. Review the plot again.")
        if epoch is not None and epoch != self.reference_epoch:
            raise DeviceError("The device reference changed. Register this placement again.")
        if travel is not None and self.travel != travel:
            raise DeviceError("Plotter travel changed before starting the job. Try again.")

    @property
    def travel(self) -> Tuple[float, float]:
        return self.settings.travel

    def clamp(self, x: float, y: float) -> Tuple[float, float]:
        tx, ty = self.travel
        return (min(max(0.0, x), tx), min(max(0.0, y), ty))

    # --- connection ---

    def make_backend(self, mock):
        return MockBackend() if mock else RealBackend()

    def connect(self, target: Optional[str] = None) -> Dict:
        with self._lock:
            if target not in (None, "simulator", "plotter"):
                raise DeviceError("Unknown connection target.")
            if self.connected:
                if target and target != self.target:
                    raise DeviceError("Disconnect the current device before switching.")
                return self.status()
            mock = self.default_mock if target is None else target == "simulator"
            backend = self.make_backend(mock)
            try:
                firmware = backend.open(self.settings)
                backend.penup()
            except Exception:
                backend.close()
                raise
            self.backend = backend
            self.mock = mock
            self.firmware = firmware
            self.plot = PlotState()
            self.connected = True
            self.reference_epoch += 1
            self._known_at_release = False
            self._steps_valid = True
            self.position = (0.0, 0.0)
            self._last_known_position = (0.0, 0.0)
            self.position_known = True
            self.motors_on = self.backend.holds_idle_motors
            self.pen_is_up = True
            return self.status()

    def refresh_settings(self, settings: Optional[Settings] = None) -> None:
        """Adopt changed settings, and push them to the plotter if it is live.

        Without this the servo keeps whatever heights it was given at connect
        time, and changing pen-up/pen-down in the UI does nothing until the
        next reconnect. During a plot there is no interactive session to update
        - the worker applies any deferred changes after it reopens control.
        """
        with self._lock:
            if settings is not None:
                self.settings = settings
            # The driver update() enables the motors. Defer hardware updates
            # while released so editing settings cannot silently lock the carriage.
            if self.connected and not self.plot.running and (self.motors_on or not self.backend.holds_idle_motors):
                self.backend.apply_settings(self.settings)

    @property
    def target(self):
        if self.connected:
            return "simulator" if self.mock else "plotter"
        return None

    def disconnect(self) -> Dict:
        with self._lock:
            if self.plot.running:
                raise DeviceError("Stop the current job before disconnecting.")
            if self.connected:
                self.backend.close()
                self.reference_epoch += 1
            self.connected = False
            self.firmware = ""
            self.plot = PlotState()
            self.motors_on = False
            self.position_known = False
            self._known_at_release = False
            self._steps_valid = False
            return self.status()

    # --- movement ---

    def _sync_position(self) -> None:
        self.position = self.backend.turtle_pos()
        self._last_known_position = self.position

    def goto(self, x: float, y: float) -> Dict:
        with self._lock:
            self._require_ready()
            x, y = self.clamp(x, y)
            self._known_at_release = False
            try:
                self.backend.moveto(x, y)
                self._sync_position()
            except Exception:
                self.position_known = False
                self._steps_valid = False
                self.reference_epoch += 1
                raise
            return self.status()

    def approach(self, x: float, y: float, *, expected_target: str,
                 expected_reference_epoch: int, planned_travel: Tuple[float, float]) -> Dict:
        """Lift the pen and move to a predicted registration mark in one device operation."""
        with self._lock:
            self._require_ready()
            self._require_reference(expected_target, expected_reference_epoch, planned_travel)
            if not (0 <= x <= self.travel[0] and 0 <= y <= self.travel[1]):
                raise DeviceError("The predicted mark is beyond travel. Reposition and realign.")
            self.set_pen(True)
            return self.goto(x, y)

    def jog(self, dx: float, dy: float) -> Dict:
        with self._lock:
            self._require_ready()
            x, y = self.position
            return self.goto(x + dx, y + dy)

    def walk_home(self) -> Dict:
        """Return to home, recovering the position first if a stop lost it.

        A stopped plot leaves the carriage mid-drawing with our tracked
        position stale - but the motors stayed on, so the EBB's step counters
        are still true. That is a different situation from a motors-off cycle,
        where nothing observable survives, and it does not need the carriage
        parked by hand first.
        """
        with self._lock:
            if not self.connected:
                raise DeviceError("not connected")
            if self.plot.running:
                raise DeviceError("a plot is running")
            if not self.position_known:
                if not self.motors_on or not self._steps_valid:
                    raise DeviceError(
                        "position unknown. The step counters cannot verify whether the carriage "
                        "was moved by hand. Return it to the home corner and "
                        "use RESET TO HOME."
                    )
                self.backend.penup()
                self.pen_is_up = True
                self.backend.walk_home_by_steps(self.settings)
                if not self.backend.interactive_available:
                    self.disconnect()
                    raise DeviceError("Could not reconnect to the AxiDraw after walking home.")
                self.position = (0.0, 0.0)
                self._last_known_position = (0.0, 0.0)
                self.position_known = True
                return self.status()
            self._require_ready()
            self.backend.penup()
            self.pen_is_up = True
            return self.goto(0.0, 0.0)

    # --- pen ---

    def set_pen(self, up: bool) -> Dict:
        with self._lock:
            if not self.connected:
                raise DeviceError("not connected")
            if self.plot.running:
                raise DeviceError("a plot is running")
            try:
                self.backend.penup() if up else self.backend.pendown()
            except PlotInterrupted:
                self.position_known = False
                self._known_at_release = False
                self._steps_valid = False
                self.reference_epoch += 1
                raise
            self.pen_is_up = up
            return self.status()

    def test_pen(self):
        self.set_pen(False)
        time.sleep(0.8)
        return self.set_pen(True)

    def toggle_pen(self) -> Dict:
        return self.set_pen(not self.pen_is_up)

    # --- motors ---

    def disable_motors(self) -> Dict:
        """Release the steppers. Always invalidates the tracked position."""
        with self._lock:
            if not self.connected:
                raise DeviceError("not connected")
            if self.plot.running:
                raise DeviceError("a plot is running")
            # Raise the pen first: never leave it resting on the paper.
            self.set_pen(True)
            self._last_known_position = self.position
            if self.motors_on or self.position_known:
                self._known_at_release = self.position_known
            # A transport error can follow delivery of the release command.
            self.reference_epoch += 1
            self._steps_valid = False
            self.motors_on = False
            self.position_known = False
            self.backend.set_motors(False)
            return self.status()

    def enable_motors(self, assert_unmoved: bool = False) -> Dict:
        """Re-enable the steppers.

        `assert_unmoved` restores the previous position on the user's word. The
        machine cannot verify it - there is no sensor that could - so this is
        recorded as an assertion, not a measurement.
        """
        with self._lock:
            if not self.connected:
                raise DeviceError("not connected")
            if self.plot.running:
                raise DeviceError("a plot is running")
            if assert_unmoved and not (self.position_known or self._known_at_release):
                raise DeviceError("The last position is unknown. Re-establish the carriage home position.")
            self.backend.apply_settings(self.settings)
            if self.backend.holds_idle_motors:
                self.backend.set_motors(True)
            self.motors_on = self.backend.holds_idle_motors
            if assert_unmoved:
                self.position = self._last_known_position
                self.position_known = True
                self._steps_valid = True
            return self.status()

    def reset_to_home(self) -> Dict:
        """Declare the carriage to be at the home corner and re-zero there.

        Trustworthy because home is a mechanical hard stop: the user can put the
        carriage there exactly, by hand, every time.
        """
        with self._lock:
            if not self.connected:
                raise DeviceError("not connected")
            if self.plot.running:
                raise DeviceError("a plot is running")
            # Re-entering the session is what actually zeroes pyaxidraw's turtle.
            self.reference_epoch += 1
            self.position_known = False
            self._known_at_release = False
            self._steps_valid = False
            self.backend.close()
            self.firmware = self.backend.open(self.settings)
            self.backend.penup()
            self.pen_is_up = True
            self.motors_on = self.backend.holds_idle_motors
            self.position = (0.0, 0.0)
            self._last_known_position = (0.0, 0.0)
            self.position_known = True
            self._steps_valid = True
            return self.status()

    # --- plotting ---

    def start_plot(self, svg: str, estimate_dict: Optional[Dict] = None,
                   planned_travel: Optional[Tuple[float, float]] = None,
                   expected_target: Optional[str] = None, wait_for_view: bool = False, *,
                   expected_reference_epoch: Optional[int] = None, strict_order: bool = False,
                   on_complete: Optional[Callable[[Dict], None]] = None,
                   owner_id: Optional[str] = None, tile_context: Optional[Dict] = None) -> Dict:
        with self._lock:
            self._require_ready()
            self._require_reference(expected_target, expected_reference_epoch, planned_travel)
            job_settings = replace(self.settings)
            # Plot mode never asks the machine where the carriage is. plot_setup
            # hard-assigns the parking position (axidraw_conf start_pos_x/y,
            # which is 0,0) as its starting point, so it believes the carriage
            # is at home no matter where interactive jogging actually left it -
            # at the last captured corner, most likely. The whole drawing would
            # come out offset by that vector. Walk home first, while the
            # interactive session still knows where we are.
            self.walk_home()
            self.backend.prepare_plot(wait_for_view)
            self._known_at_release = False
            self.plot = job = PlotState(running=True, started_at=time.monotonic(),
                                        estimate=estimate_dict, owner_id=owner_id,
                                        tile_context=tile_context)
            # Strict SDK order disables both path joining and reversal. Apply
            # it only to this batch so normal plots retain their preferences.
            run_settings = replace(job_settings, reordering=4) if strict_order else job_settings

            def worker() -> None:
                try:
                    report = self.backend.run_plot(svg, run_settings)
                    with self._lock:
                        self.plot.report = report.to_dict()
                except PlotInterrupted as exc:
                    with self._lock:
                        self.plot.stopped = True
                        if exc.code in (101, 104):
                            self.plot.error = str(exc)
                            self.reference_epoch += 1
                            self.motors_on = False
                            self._steps_valid = False
                except Exception as exc:                       # noqa: BLE001
                    with self._lock:
                        self.plot.error = str(exc)
                        if not self.mock:
                            self._steps_valid = False
                            self.reference_epoch += 1
                finally:
                    with self._lock:
                        self.plot.running = False
                        self.plot.finished_at = time.monotonic()
                        self.pen_is_up = True
                        if self.mock and self.backend.simulation:
                            simulated = self.backend.simulation.snapshot()
                            self.position = tuple(simulated["position"])
                            self._last_known_position = self.position
                            self.position_known = True
                            self.pen_is_up = simulated["pen_up"]
                        elif not self.backend.interactive_available:
                            # The plot outcome is independent of subsequently
                            # reclaiming the interactive USB connection.
                            self.connected = False
                            self.firmware = ""
                            self.position_known = False
                            self.motors_on = False
                            self._steps_valid = False
                            self.reference_epoch += 1
                        elif self.plot.stopped or self.plot.error:
                            # An interrupted plot may not have parked at home,
                            # and we have no way to ask the machine where it
                            # stopped. Do not claim to know.
                            self.position_known = False
                        else:
                            # A completed plot ends with the carriage at home.
                            self.position = (0.0, 0.0)
                            self._last_known_position = (0.0, 0.0)
                            self.position_known = True
                        # The backend reopened interactive control with the
                        # job's frozen model and pen settings. Apply edits
                        # made during the job now, as refresh_settings defers them.
                        if self.settings != job_settings:
                            try:
                                self.refresh_settings()
                            except Exception as exc:
                                if self.plot.error is None:
                                    self.plot.error = f"could not refresh plotter settings: {exc}"
                        final = job.to_dict()
                    # The workflow may need its own lock to persist the ledger.
                    # Never acquire it under the device lock or read a newer job.
                    if on_complete is not None:
                        try:
                            on_complete(final)
                        except Exception as exc:
                            logging.getLogger(__name__).exception("Could not record plot completion")
                            with self._lock:
                                job.error = f"Could not record plot completion: {exc}"

            self._plot_thread = threading.Thread(target=worker, name="poiesis-plot", daemon=True)
            self._plot_thread.start()
            return self.status()

    def stop_plot(self, expected_owner_id: Optional[str] = None) -> Dict:
        with self._lock:
            if not self.plot.running:
                raise DeviceError("no plot is running")
            if expected_owner_id is not None and self.plot.owner_id != expected_owner_id:
                raise DeviceError("A different plot is running.")
            ok = self.backend.request_stop()
            self.plot.stopped = True
            if not ok:
                raise DeviceError(
                    "could not signal a stop; use the AxiDraw's physical pause button"
                )
            return self.status()

    # --- status ---

    def start_playback(self, job_id: str):
        with self._lock:
            job = self.backend.simulation if self.mock else None
            if job is None or job.id != job_id:
                raise KeyError(job_id)
            job.start_playback()
            return job.snapshot()

    def simulation_trajectory(self, job_id: str) -> Optional[Dict]:
        """Read a job's frozen plan, never rebuild it from the current project."""
        with self._lock:
            job = self.backend.simulation if self.mock else None
            if job is None or job.id != job_id:
                raise KeyError(job_id)
            return job.trajectory()

    def status(self) -> Dict:
        with self._lock:
            tx, ty = self.travel
            plot = self.plot.to_dict()
            simulation = self.backend.simulation.snapshot() if self.connected and self.mock and self.backend.simulation else None
            plot["simulation"] = simulation
            if simulation:
                plot["elapsed"] = simulation["elapsed"]
                if self.plot.running:
                    self.position = tuple(simulation["position"])
                    self._last_known_position = self.position
                    self.pen_is_up = simulation["pen_up"]
            return {
                "connected": self.connected,
                "target": self.target,
                "mock": self.mock,
                "firmware": self.firmware,
                "position": list(self.position),
                "position_known": self.position_known,
                "reference_epoch": self.reference_epoch,
                "pen_up": self.pen_is_up,
                "motors_on": self.motors_on,
                "automatic_motor_release": self.connected and not self.backend.holds_idle_motors,
                "travel": [tx, ty],
                "model": self.settings.model,
                "model_label": MODELS.get(self.settings.model, MODELS[1])[0],
                "busy": self.plot.running,
                "plot": plot,
            }
