"""A drawing library for fretboards and tablature, in plain polylines.

Shared by every fretboard generator in this folder. It imports nothing from
Poiesis, so any generator built on it still runs on its own with the app shut
down - `python generators/guitar_tab.py` is a real thing you can do.

    geom          polyline primitives and transforms
    stroke_text   single-stroke type, read from the vendored Hershey fonts
    pitch         notes, intervals, scales, chords, tunings
    board         a neck: strings, frets, inlays, dots
    tabstaff      one system of tablature
    layout        flowing a document down a page
    tabdoc        reading a poiesis.tab/1 file
"""
from . import board, geom, layout, pitch, stroke_text, tabdoc, tabstaff  # noqa: F401

__all__ = ["board", "geom", "layout", "pitch", "stroke_text", "tabdoc", "tabstaff"]
