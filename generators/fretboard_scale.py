"""A scale or chord shape marked on a fretboard."""

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import _bootstrap                                                  # noqa: E402
_bootstrap.freshen()
from _fretboard import diagram, geom, pitch              # noqa: E402

NAME = "Fretboard scale"
DESCRIPTION = "A readable scale or chord map, with labeled strings and fret positions."
SPACE = "area-local"

_SCALES = [[k, v["name"]] for k, v in pitch.SCALES.items()]
_CHORDS = [[k, v["name"]] for k, v in pitch.CHORD_TYPES.items()]

PARAMS = [
    {"key": "root", "type": "choice", "label": "Root", "default": "C",
     "choices": [[n, n] for n in ["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"]]},
    {"key": "kind", "type": "choice", "label": "Diagram", "default": "scale",
     "choices": [["scale", "Scale"], ["chord", "Chord"]]},
    {"key": "scale", "type": "choice", "label": "Scale", "default": "major",
     "choices": _SCALES, "visible_when": {"kind": "scale"}},
    {"key": "chord", "type": "choice", "label": "Chord", "default": "maj",
     "choices": _CHORDS, "visible_when": {"kind": "chord"}},
    {"key": "instrument", "type": "choice", "label": "Instrument",
     "default": "guitar",
     "choices": [["guitar", "Guitar (6)"], ["bass", "Bass (4)"]]},
    {"key": "frets", "type": "int", "label": "Frets shown", "default": 12,
     "min": 3, "max": 24},
    {"key": "first_fret", "type": "int", "label": "Starting fret", "default": 0,
     "min": 0, "max": 22},
    {"key": "label", "type": "choice", "label": "Note labels", "default": "degree",
     "choices": [["degree", "Scale degree"], ["note", "Note name"],
                 ["none", "None"]]},
    {"key": "title", "type": "bool", "label": "Heading", "default": True},
    {"key": "fret_numbers", "type": "bool", "label": "Fret numbers",
     "default": True},
    {"key": "margin", "type": "float", "label": "Margin (in)", "default": 0.3,
     "min": 0.0, "max": 2.0, "step": 0.05},
]


def generate(p, ctx):
    """Return a measured reference diagram with clear note-label interiors."""
    return diagram.compose(p, ctx).polylines


if __name__ == "__main__":
    import types

    params = {q["key"]: q["default"] for q in PARAMS}
    ctx = types.SimpleNamespace(width=10.0, height=4.0)
    for kind, root, which in (("scale", "C", "major"), ("scale", "A",
                                                        "pentatonic_minor"),
                              ("chord", "F", "maj7")):
        params.update(kind=kind, root=root, scale=which, chord=which
                      if kind == "chord" else params["chord"])
        polys = generate(types.SimpleNamespace(**params), ctx)
        print(f"{kind:>5} {root:<2} {which:<18} {len(polys):>4} polylines  "
              f"bbox {[round(v, 2) for v in geom.bbox(polys)]}")
