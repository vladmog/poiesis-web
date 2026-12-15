"""Hand geometry to pyaxidraw.

We emit an SVG sized exactly to the machine's travel, with one user unit per
inch, so document coordinates *are* plotter coordinates. That, plus
auto_rotate off, means what we computed is what gets drawn.

Going through an SVG rather than driving lineto() point by point is deliberate:
it keeps pyaxidraw's acceleration planning, path joining, reordering, resume
support and time estimation, all of which we would otherwise have to reinvent
worse.
"""
from __future__ import annotations

import contextlib
import io
import os
from dataclasses import dataclass
from decimal import Decimal
from typing import Collection, Dict, List, Optional, Sequence, Tuple
from xml.sax.saxutils import escape

from .placement import TRAVEL_X, TRAVEL_Y
from .geometry import Polyline

# Options we pass straight through to ad.options before a run.
PLOT_OPTION_KEYS = (
    "speed_pendown", "speed_penup", "accel",
    "pen_pos_up", "pen_pos_down",
    "pen_rate_raise", "pen_rate_lower",
    "pen_delay_up", "pen_delay_down",
    "const_speed", "reordering", "model", "penlift",
)


def travel_precision(travel, places):
    """Keep a custom travel limit representable when serializing intersections."""
    return tuple(max(places, -Decimal(str(limit)).as_tuple().exponent) for limit in travel)


def _fmt(v: float, places: int) -> str:
    """Trim coordinates to sub-step precision; the AxiDraw resolves ~1/2874 in."""
    return f"{v:.{places}f}".rstrip("0").rstrip(".") or "0"


def to_svg(
    polylines: Sequence[Polyline],
    travel: Tuple[float, float] = (TRAVEL_X, TRAVEL_Y),
    title: str = "Poiesis plot",
    *,
    layer_starts: Collection[int] = (),
) -> str:
    """Wrap polylines as an SVG in inches, sized to the machine's travel."""
    tx, ty = travel
    x_places, y_places = travel_precision(travel, 5)
    # PyAxiDraw can join nearby ends anywhere within a layer, even across
    # separate SVG paths. A layer boundary preserves a lift over skipped ink.
    namespace = ' xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"' if layer_starts else ''
    layer = ' inkscape:groupmode="layer"' if layer_starts else ''
    # Stroke width is cosmetic, but some SVG renderers discard zero-width ink.
    group = (f'<g{layer} fill="none" stroke="black" stroke-width="0.003" '
             'stroke-linecap="round" stroke-linejoin="round">')
    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        f'<svg xmlns="http://www.w3.org/2000/svg"{namespace} version="1.1" '
        f'width="{tx}in" height="{ty}in" viewBox="0 0 {tx} {ty}">',
        f"<title>{escape(title)}</title>",
        group,
    ]
    for index, pl in enumerate(polylines):
        if len(pl) < 2:
            continue
        if index in layer_starts:
            parts.extend(("</g>", group))
        pts = " ".join(f"{_fmt(x, x_places)},{_fmt(y, y_places)}" for x, y in pl)
        parts.append(f'<polyline points="{pts}"/>')
    parts.append("</g></svg>")
    return "\n".join(parts)


def apply_settings(ad, settings: Dict) -> None:
    """Copy our settings onto an AxiDraw instance's options.

    Script options override axidraw_conf.py, which is the documented precedence.
    """
    for key in PLOT_OPTION_KEYS:
        if key in settings and settings[key] is not None:
            setattr(ad.options, key, settings[key])
    # These are ours to control, not the user's: the geometry is already in
    # absolute plotter inches, so any rotation or re-fitting would corrupt it.
    ad.options.auto_rotate = False


M_TO_IN = 39.3700787


@contextlib.contextmanager
def quiet():
    """Swallow writes that go straight to sys.stdout."""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        yield buf


def make_axidraw(sink: Optional[List[str]] = None):
    """Build an AxiDraw that reports to us instead of to the terminal.

    pyaxidraw talks to the user through a logging handler, so redirecting
    sys.stdout does not silence it - the handler holds the original stream.
    Passing our own message function at construction is the supported way in,
    and it keeps the messages rather than discarding them, which matters when
    something goes wrong and we need to tell the user what the machine said.
    """
    from pyaxidraw import axidraw

    messages = sink if sink is not None else []
    return axidraw.AxiDraw(
        default_logging=False,
        user_message_fun=lambda msg: messages.append(str(msg).rstrip()),
    ), messages


@dataclass
class PlotReport:
    time_estimate: float = 0.0        # seconds
    distance_pendown: float = 0.0     # metres - pyaxidraw reports metres
    distance_total: float = 0.0       # metres
    pen_lifts: int = 0

    def to_dict(self) -> Dict:
        return {
            "time_estimate": self.time_estimate,
            "time_text": format_duration(self.time_estimate),
            "distance_pendown_m": self.distance_pendown,
            "distance_pendown_in": self.distance_pendown * M_TO_IN,
            "distance_total_m": self.distance_total,
            "pen_lifts": self.pen_lifts,
        }


@dataclass(frozen=True)
class SimulationSegment:
    """One planned motor move or stationary pen-lift interval, in seconds/inches."""

    t0: float
    t1: float
    start: Tuple[float, float]
    end: Tuple[float, float]
    pen_up: bool


@dataclass(frozen=True)
class SimulationPlan:
    report: PlotReport
    segments: Tuple[SimulationSegment, ...]


def format_duration(seconds: float) -> str:
    seconds = max(0, int(round(seconds)))
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def _read_report(ad) -> PlotReport:
    def num(name, default=0.0):
        v = getattr(ad, name, default)
        try:
            return float(v)
        except (TypeError, ValueError):
            return default

    return PlotReport(
        time_estimate=num("time_estimate"),
        distance_pendown=num("distance_pendown"),
        distance_total=num("distance_total"),
        pen_lifts=int(num("pen_lifts")),
    )


def estimate(svg: str, settings: Optional[Dict] = None) -> PlotReport:
    """Run pyaxidraw's planner in preview mode.

    This touches no USB and needs no plotter attached, but the numbers are the
    real ones - the same motion planner that will drive the machine.
    """
    ad, _ = make_axidraw()
    with quiet():
        ad.plot_setup(svg)
        apply_settings(ad, settings or {})
        ad.options.preview = True
        ad.options.report_time = True
        ad.options.rendering = 3
        ad.plot_run()
    return _read_report(ad)


def simulation_plan(svg: str, settings: Optional[Dict] = None) -> SimulationPlan:
    """Capture the real planner's ordered, timed commands without opening USB.

    Observing an individual driver's preview hooks preserves acceleration,
    joining/reordering, pen-lift delays and the final trip home. No global
    patches or inferred traversal of the input artwork are involved.
    """
    ad, _ = make_axidraw()
    segments = []
    log_move = ad.preview.log_sm_move
    rest = ad.preview.v_chart.rest

    def point(x, y):
        # Floating-point motor arithmetic can return home at -2e-16 inches.
        return tuple(0.0 if abs(value) < 1e-12 else value for value in (x, y))

    def capture_move(driver, move):
        end_time = driver.plot_status.stats.pt_estimate / 1000.0
        duration = move[1][2] / 1000.0
        segments.append(SimulationSegment(
            end_time - duration, end_time,
            point(driver.pen.phys.xpos, driver.pen.phys.ypos),
            point(move[2][0], move[2][1]), bool(driver.pen.phys.z_up),
        ))
        log_move(driver, move)

    def capture_rest(driver, milliseconds):
        start_time = driver.plot_status.stats.pt_estimate / 1000.0
        rest(driver, milliseconds)
        if milliseconds > 0:
            pos = point(driver.pen.phys.xpos, driver.pen.phys.ypos)
            # The preview hook runs before pen_raise/pen_lower updates z_up.
            # An unknown initial height is raised; all other calls toggle it.
            segments.append(SimulationSegment(
                start_time, driver.plot_status.stats.pt_estimate / 1000.0,
                pos, pos, not bool(driver.pen.phys.z_up),
            ))

    ad.preview.log_sm_move = capture_move
    ad.preview.v_chart.rest = capture_rest
    with quiet():
        ad.plot_setup(svg)
        apply_settings(ad, settings or {})
        ad.options.preview = True
        ad.options.report_time = True
        # Capture the commands directly; no extra preview SVG is needed.
        ad.options.rendering = 0
        ad.plot_run()
    report = _read_report(ad)
    # Fail visibly if a driver update adds unobserved timing, rather than
    # presenting an animation with an unrelated progress percentage.
    if segments and abs(segments[-1].t1 - report.time_estimate) > 1e-6:
        raise RuntimeError("the plot planner returned inconsistent simulation timing")
    return SimulationPlan(report, tuple(segments))
