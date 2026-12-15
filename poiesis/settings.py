"""Settings, defaulted from the local axidraw_conf.py copy.

The four the spec names - drawing speed, traverse speed, pen down height, pen up
height - are first-class here. Everything else is available but secondary.

Precedence follows pyaxidraw's own documented order: axidraw_conf.py provides
the defaults, and what we set on ad.options overrides it.
"""
from __future__ import annotations

import importlib.util
import json
import math
from dataclasses import asdict, dataclass, fields
from pathlib import Path
from typing import Any, Dict, Optional

ROOT = Path(__file__).resolve().parent.parent
CONF_PATH = ROOT / "axidraw_conf.py"
PROFILE_DIR = ROOT / "profiles"
SETTINGS_PATH = PROFILE_DIR / "settings.json"

# AxiDraw model number -> (label, x travel, y travel) in inches.
MODELS: Dict[int, Any] = {
    1: ("AxiDraw V2 / V3 / SE-A4", 11.81, 8.58),
    2: ("AxiDraw V3/A3 or SE/A3", 16.93, 11.69),
    3: ("AxiDraw V3 XLX", 23.42, 8.58),
    4: ("AxiDraw MiniKit", 6.30, 4.00),
    5: ("AxiDraw SE/A1", 34.02, 23.39),
    6: ("AxiDraw SE/A2", 23.39, 17.01),
    7: ("AxiDraw V3/B6", 7.48, 5.51),
}


def load_conf_defaults() -> Dict[str, Any]:
    """Read defaults out of this project's own axidraw_conf.py copy."""
    if not CONF_PATH.exists():
        return {}
    spec = importlib.util.spec_from_file_location("_axidraw_conf", CONF_PATH)
    if spec is None or spec.loader is None:
        return {}
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return {k: getattr(mod, k) for k in dir(mod) if not k.startswith("_")}


@dataclass
class Settings:
    # --- the four the spec calls for ---
    speed_pendown: int = 25      # drawing speed
    speed_penup: int = 75        # traverse speed
    pen_pos_down: int = 30       # pen down height
    pen_pos_up: int = 60         # pen up height
    # --- supporting motion settings ---
    accel: int = 75
    pen_rate_raise: int = 75
    pen_rate_lower: int = 50
    pen_delay_up: int = 0
    pen_delay_down: int = 0
    const_speed: bool = False
    reordering: int = 0
    model: int = 1
    penlift: int = 1
    port: Optional[str] = None
    stroke_width_mm: float = 0.3
    # --- app-side placement defaults ---
    jog_step: float = 0.1
    margin: float = 0.0
    fit_mode: str = "contain"
    align: str = "cc"

    @property
    def travel(self):
        return MODELS.get(self.model, MODELS[1])[1:3]

    def plot_options(self) -> Dict[str, Any]:
        """Just the keys pyaxidraw understands."""
        skip = {"jog_step", "margin", "fit_mode", "align", "port", "stroke_width_mm"}
        options = {f.name: getattr(self, f.name) for f in fields(self) if f.name not in skip}
        # Legacy profiles could ask the SDK to reorder on every estimate.
        # Ordinary jobs retain their path-joining choice; Studio orders only on demand.
        options["reordering"] = 4 if self.reordering in (3, 4) else 0
        return options

    def to_dict(self) -> Dict[str, Any]:
        d = asdict(self)
        d["travel"] = list(self.travel)
        d["model_label"] = MODELS.get(self.model, MODELS[1])[0]
        return d

    def update(self, data: Dict[str, Any]) -> "Settings":
        valid = {f.name: f.type for f in fields(self)}
        for k, v in data.items():
            if k not in valid or v is None:
                continue
            cur = getattr(self, k)
            try:
                if isinstance(cur, bool) or k == "const_speed":
                    v = bool(v)
                elif isinstance(cur, int) and not isinstance(cur, bool):
                    v = int(v)
                elif isinstance(cur, float):
                    v = float(v)
            except (TypeError, ValueError):
                continue
            if k == "stroke_width_mm" and not (math.isfinite(v) and v >= 0.01):
                continue
            setattr(self, k, v)
        return self

    @classmethod
    def defaults(cls) -> "Settings":
        conf = load_conf_defaults()
        s = cls()
        for f in fields(cls):
            if f.name in conf:
                try:
                    setattr(s, f.name, type(getattr(s, f.name))(conf[f.name]))
                except (TypeError, ValueError):
                    pass
        return s

    @classmethod
    def load(cls) -> "Settings":
        s = cls.defaults()
        if SETTINGS_PATH.exists():
            try:
                s.update(json.loads(SETTINGS_PATH.read_text()))
            except (ValueError, OSError):
                pass
        return s

    def save(self) -> None:
        PROFILE_DIR.mkdir(parents=True, exist_ok=True)
        SETTINGS_PATH.write_text(json.dumps(asdict(self), indent=2))
