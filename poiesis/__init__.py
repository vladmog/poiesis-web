"""Poiesis - an AxiDraw control interface."""
import json
from pathlib import Path

__version__ = json.loads((Path(__file__).parent / "static" / "version.json").read_text())["version"]
