"""Use Studio's machine state, plot scopes and tile journal with browser USB."""
import json
import time
import uuid
from xml.etree import ElementTree as ET

import browser_planner
from poiesis.device import AxiDrawSession, DeviceError, MockBackend, PlotState
from poiesis.plotter import PlotReport, SimulationPlan, SimulationSegment


def geometry(svg, options):
    paths, breaks = [], []
    for group in ET.fromstring(svg):
        if not group.tag.endswith('}g'):
            continue
        breaks.append(len(paths))
        for line in group:
            paths.append([[float(n)*25.4 for n in pair.split(',')]
                          for pair in line.attrib['points'].split()])
    return paths, dict(options, breaks=breaks)


def describe(paths, options, replay=False):
    result = browser_planner.describe(paths, options, replay).to_py()
    report = PlotReport(result['seconds'], result['draw'], result['total'], result['lifts'])
    segments = tuple(SimulationSegment(t0, t1, [v/25.4 for v in a], [v/25.4 for v in b], up)
                     for t0, t1, a, b, up in result['segments'])
    return SimulationPlan(report, segments)


def estimate(svg, settings=None):
    return describe(*geometry(svg, settings or {})).report


class UsbBackend(MockBackend):
    """Stage interactive orders. The worker waits for USB before returning status."""
    holds_idle_motors = False

    def __init__(self, orders):
        super().__init__()
        self.orders = orders

    def send(self, action, **args):
        self.orders.append(dict(action=action, **args))

    def open(self, settings):
        self._pos = (0., 0.)
        self.apply_settings(settings)
        return 'Browser USB'

    def close(self):
        # reset_to_home also closes and reopens the backend to re-zero it.
        pass

    def apply_settings(self, settings):
        self.send('configure', settings=settings.plot_options())

    def moveto(self, x, y):
        self.send('move', start=self._pos, end=[x, y])
        self._pos = (x, y)

    def penup(self):
        self.send('pen', down=False)

    def pendown(self):
        self.send('pen', down=True)

    def set_motors(self, on):
        self.send('motors', on=on)


class BrowserSession(AxiDrawSession):
    def __init__(self, settings):
        super().__init__(mock=True, settings=settings)
        self.orders = []
        self.journal_dirty = False
        self.run_id = None
        self.complete_callback = None
        self.paused_at = None

    def make_backend(self, mock):
        return MockBackend() if mock else UsbBackend(self.orders)

    def connect(self, target=None):
        already_connected = self.connected
        status = super().connect(target)
        if not already_connected and not self.mock:
            # Make release and readback the final operation after servo setup.
            self.backend.set_motors(False)
        return status

    def test_pen(self):
        self.set_pen(False)
        if not self.mock:
            self.backend.send('dwell', ms=800)
        return self.set_pen(True)

    def disconnect(self):
        if self.connected and not self.mock and not self.plot.running:
            self.backend.penup()
            self.backend.set_motors(False)
            self.backend.send('disconnect')
        return super().disconnect()

    def start_plot(self, svg, estimate_dict=None, planned_travel=None, expected_target=None,
                   wait_for_view=False, *, expected_reference_epoch=None, strict_order=False,
                   on_complete=None, owner_id=None, tile_context=None):
        self._require_ready()
        self._require_reference(expected_target, expected_reference_epoch, planned_travel)
        paths, options = geometry(svg, self.settings.plot_options())
        options.update(strict_order=strict_order)
        if not paths:
            raise DeviceError('There are no strokes to plot.')
        plan = describe(paths, options, self.mock)
        self.walk_home()
        self.paused_at = None
        self.run_id = uuid.uuid4().hex
        self.complete_callback = on_complete
        self.plot = PlotState(running=True, started_at=time.monotonic(), owner_id=owner_id,
                              tile_context=tile_context, estimate=plan.report.to_dict())
        if self.mock:
            self.backend.prepare_simulation(wait_for_view).begin(plan)
        else:
            self.backend.send('run', id=self.run_id, paths=paths, settings=options,
                              bed=[v*25.4 for v in self.travel])
        return self.status()

    def finish(self, ident, error='', stopped=False):
        if not self.plot.running or ident != self.run_id:
            return
        self.plot.running = False
        self.plot.finished_at = time.monotonic()
        self.plot.error = error or None
        self.plot.stopped = stopped
        self.plot.report = None if error or stopped else self.plot.estimate
        self.pen_is_up = True
        if self.mock:
            self.position = tuple(self.backend.simulation.snapshot()['position'])
            self.backend._pos = self.position
        elif error or stopped:
            self.position_known = self.motors_on = self._steps_valid = self._known_at_release = False
            self.reference_epoch += 1
        else:
            self.position = self.backend._pos = self._last_known_position = (0., 0.)
            self.motors_on = False
            self.position_known = True
        callback, self.complete_callback = self.complete_callback, None
        if callback:
            callback(self.plot.to_dict())
            self.journal_dirty = True

    def stop_plot(self, expected_owner_id=None):
        if not self.plot.running or expected_owner_id and self.plot.owner_id != expected_owner_id:
            raise DeviceError('No matching plot is running.')
        if self.mock:
            self.backend.simulation.stop()
            self.finish(self.run_id, stopped=True)
        else:
            self.backend.send('stop', id=self.run_id)
        return self.status()

    def progress(self, ident, position, down):
        if self.plot.running and ident == self.run_id:
            self.position = tuple(position)
            self.pen_is_up = not down

    def motor_power(self, ident, enabled):
        if self.plot.running and self.run_id == ident:
            self.motors_on = enabled

    def pause_clock(self, ident, paused):
        if not self.plot.running or self.run_id != ident:
            return
        if paused and self.paused_at is None:
            self.paused_at = time.monotonic()
        elif not paused and self.paused_at is not None:
            self.plot.started_at += time.monotonic() - self.paused_at
            self.paused_at = None

    def status(self):
        if self.mock and self.plot.running:
            sim = self.backend.simulation
            snap = sim.snapshot()
            if snap['phase'] == 'running' and snap['elapsed'] >= snap['duration']:
                sim.finish()
                self.finish(self.run_id)
        status = super().status()
        if self.plot.running and self.paused_at is not None:
            status['plot']['elapsed'] = self.paused_at - self.plot.started_at
        return status

    def transport_error(self, message):
        if self.mock:
            return
        self.finish(self.run_id, message)
        self.connected = self.position_known = self.motors_on = self._steps_valid = False
        self._known_at_release = False
        self.reference_epoch += 1


def drain_orders(session):
    orders = list(session.orders)
    session.orders.clear()
    return json.dumps(orders, allow_nan=False)
