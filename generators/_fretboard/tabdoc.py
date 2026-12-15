"""Read a `poiesis.tab/1` file, without importing tabsmith or Poiesis.

A generator has to run with the app shut down, so this is a small independent
reader of the same format `tabsmith` writes rather than a shared import.

It also owns **the one string-order flip in the codebase**. A tab document lists
its rows as printed - highest string on top, the way the page shows it - while
`pitch.py` follows the fretboard app and counts strings from the low one up.
Getting that backwards silently draws a piece upside down and still validates, so
it is a named function with a test rather than a `5 - i` buried in a loop.
"""
from __future__ import annotations

import json
import pathlib
from typing import Dict, List, Optional, Sequence

MUTED = -1

# generators/_fretboard/ -> generators/ -> poiesis_v01/ -> data/tabs
TABS_DIR = pathlib.Path(__file__).resolve().parent.parent.parent / "data" / "tabs"

SCHEMA = "poiesis.tab/1"


class TabDocError(ValueError):
    pass


class Event:
    __slots__ = ("col", "string", "fret", "tech")

    def __init__(self, col: int, string: int, fret: int,
                 tech: Optional[str] = None):
        self.col = col
        self.string = string
        self.fret = fret
        self.tech = tech

    @property
    def muted(self) -> bool:
        return self.fret == MUTED

    @property
    def text(self) -> str:
        return "x" if self.muted else str(self.fret)


class Annotation:
    __slots__ = ("col", "text")

    def __init__(self, col: int, text: str):
        self.col = col
        self.text = text


class System:
    __slots__ = ("width", "label", "events", "annotations")

    def __init__(self, width: int, label: Optional[str],
                 events: List[Event], annotations: List[Annotation]):
        self.width = width
        self.label = label
        self.events = events
        self.annotations = annotations


class TabDoc:
    def __init__(self, data: Dict):
        if data.get("schema") != SCHEMA:
            raise TabDocError(
                f"unknown schema {data.get('schema')!r}; expected {SCHEMA}")
        self.title = str(data.get("title") or "")
        self.artist = str(data.get("artist") or "")
        self.source_url = str(data.get("source_url") or "")
        self.capo = int(data.get("capo") or 0)
        self.method = str(data.get("method") or "parse")
        self.tuning: List[str] = [str(t) for t in (data.get("tuning") or [])]
        if not self.tuning:
            raise TabDocError("the document has no tuning")
        self.systems: List[System] = []
        for raw in data.get("systems") or []:
            events = [Event(int(e["col"]), int(e["string"]), int(e["fret"]),
                            e.get("tech")) for e in raw.get("events") or []]
            annotations = [Annotation(int(a["col"]), str(a["text"]))
                           for a in raw.get("annotations") or []]
            self.systems.append(System(int(raw.get("width") or 0),
                                       raw.get("label"), events, annotations))
        if not self.systems:
            raise TabDocError("the document has no systems")

    @property
    def strings(self) -> int:
        return len(self.tuning)

    @property
    def is_bass(self) -> bool:
        return self.strings <= 5

    def label(self) -> str:
        if self.title and self.artist:
            return f"{self.title} - {self.artist}"
        return self.title or self.artist or ""


def printed_to_pitch_order(index: int, strings: int) -> int:
    """Printed row -> `pitch.py` string index.

    Row 0 is the highest-sounding string; `pitch.py` calls the lowest string 0.
    The two orders are mirror images, so this is its own inverse.
    """
    if not 0 <= index < strings:
        raise IndexError(f"row {index} is outside a {strings}-string document")
    return strings - 1 - index


def tuning_low_to_high(doc: TabDoc) -> List[str]:
    """The document's tuning in the order `pitch.positions_for` expects."""
    return list(reversed(doc.tuning))


def load(slug_or_path) -> TabDoc:
    path = pathlib.Path(slug_or_path)
    if not path.suffix:
        path = TABS_DIR / f"{slug_or_path}.json"
    if not path.is_file():
        raise TabDocError(f"no tab file at {path}")
    try:
        return TabDoc(json.loads(path.read_text(encoding="utf-8")))
    except json.JSONDecodeError as exc:
        raise TabDocError(f"{path.name} is not valid JSON: {exc}") from None


def available() -> List[str]:
    if not TABS_DIR.is_dir():
        return []
    return sorted(p.stem for p in TABS_DIR.glob("*.json"))
