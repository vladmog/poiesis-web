"""The canonical tab document, and the rules for believing one.

`poiesis.tab/1` is the format both halves of this feature meet on: `tabsmith`
writes it, a generator reads it, and neither knows anything else about the other.

Two representation choices are load-bearing.

`Event.string` is a **row index, not a pitch**: 0 is the top printed row, which is
what the source page shows and what the staff draws. The meaning lives in
`TabDoc.tuning`, whose entries are in that same printed order. Alternate tunings,
capos, seven-string and bass tabs then need no special case anywhere - the drawing
code counts rows and the theory code reads the tuning.

`Event.col` is the **source character column, kept verbatim**. ASCII tab carries
no notated rhythm; the horizontal spacing *is* the rhythm. Preserving the column
and mapping it to inches at draw time reproduces the page's own phrasing rather
than inventing a metre it never had.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field, asdict
from typing import Any, Dict, List, Optional

SCHEMA = "poiesis.tab/1"

# Standard guitar tuning in printed order: top row is the high E.
STANDARD_TUNING = ["E4", "B3", "G3", "D3", "A2", "E2"]

# Standard four-string bass, likewise printed high to low. Bass tab is the same
# format with four rows, so it needs no separate code path - only its own tuning.
BASS_TUNING = ["G2", "D2", "A1", "E1"]

# The technique characters an ASCII tab uses between or beside fret numbers.
#   h hammer-on   p pull-off   b bend     r release
#   / slide up    \ slide down ~ vibrato  x muted/dead note
#   t tap         s slide (unspecified direction)
TECHNIQUES = "hpbr/\\~xts"

# A fret number beyond this is a transcription error, not a note.
MAX_FRET = 36

# A dead/muted note is written `x`, which is a way of striking a string rather
# than a fret on it. It is a real mark on the page, so it is a real event, but it
# has no fret - this sentinel says so, and `validate` allows it only with `x`.
MUTED = -1

_PITCH_RE = re.compile(r"^[A-Ga-g][#b]?(-?\d+)?$")


class TabError(ValueError):
    """A document could not be read, or could not be believed."""


@dataclass
class Event:
    """One fret number on one row, at one source column."""

    col: int
    string: int
    fret: int
    tech: Optional[str] = None

    def to_json(self) -> Dict[str, Any]:
        return {"col": self.col, "string": self.string, "fret": self.fret,
                "tech": self.tech}


@dataclass
class Annotation:
    """A chord symbol or section mark sitting above a system."""

    col: int
    text: str

    def to_json(self) -> Dict[str, Any]:
        return {"col": self.col, "text": self.text}


@dataclass
class System:
    """One block of stacked tab lines, read left to right."""

    width: int = 0
    label: Optional[str] = None
    events: List[Event] = field(default_factory=list)
    annotations: List[Annotation] = field(default_factory=list)

    @property
    def strings(self) -> int:
        """How many rows this system actually uses."""
        return 1 + max((e.string for e in self.events), default=-1)

    def to_json(self) -> Dict[str, Any]:
        return {"label": self.label, "width": self.width,
                "events": [e.to_json() for e in self.events],
                "annotations": [a.to_json() for a in self.annotations]}


@dataclass
class TabDoc:
    title: str = ""
    artist: str = ""
    source_url: str = ""
    fetched_at: str = ""
    tuning: List[str] = field(default_factory=lambda: list(STANDARD_TUNING))
    capo: int = 0
    systems: List[System] = field(default_factory=list)

    # Not part of the format: how the document was arrived at. Written into the
    # file so you can tell a parsed tab from a model-normalised one later.
    method: str = "parse"
    confidence: float = 1.0

    @property
    def strings(self) -> int:
        return len(self.tuning)

    @property
    def event_count(self) -> int:
        return sum(len(s.events) for s in self.systems)

    def to_json(self) -> Dict[str, Any]:
        return {
            "schema": SCHEMA,
            "title": self.title, "artist": self.artist,
            "source_url": self.source_url, "fetched_at": self.fetched_at,
            "tuning": list(self.tuning), "capo": self.capo,
            "method": self.method, "confidence": round(self.confidence, 4),
            "systems": [s.to_json() for s in self.systems],
        }

    def dumps(self) -> str:
        return json.dumps(self.to_json(), indent=2) + "\n"


def from_json(data: Dict[str, Any]) -> TabDoc:
    """Rebuild a document from parsed JSON, checking it as it goes."""
    if not isinstance(data, dict):
        raise TabError("a tab document must be a JSON object")
    schema = data.get("schema")
    if schema != SCHEMA:
        raise TabError(f"unknown schema {schema!r}; this reader speaks {SCHEMA}")

    doc = TabDoc(
        title=str(data.get("title") or ""),
        artist=str(data.get("artist") or ""),
        source_url=str(data.get("source_url") or ""),
        fetched_at=str(data.get("fetched_at") or ""),
        tuning=[str(t) for t in (data.get("tuning") or STANDARD_TUNING)],
        capo=int(data.get("capo") or 0),
        method=str(data.get("method") or "parse"),
        confidence=float(data.get("confidence", 1.0)),
    )
    for i, raw in enumerate(data.get("systems") or []):
        if not isinstance(raw, dict):
            raise TabError(f"system {i} is not an object")
        sysm = System(width=int(raw.get("width") or 0),
                      label=(str(raw["label"]) if raw.get("label") else None))
        for j, ev in enumerate(raw.get("events") or []):
            try:
                sysm.events.append(Event(col=int(ev["col"]), string=int(ev["string"]),
                                         fret=int(ev["fret"]),
                                         tech=(str(ev["tech"]) if ev.get("tech") else None)))
            except (KeyError, TypeError, ValueError) as exc:
                raise TabError(f"system {i} event {j} is malformed: {exc}") from None
        for j, an in enumerate(raw.get("annotations") or []):
            try:
                sysm.annotations.append(Annotation(col=int(an["col"]), text=str(an["text"])))
            except (KeyError, TypeError, ValueError) as exc:
                raise TabError(f"system {i} annotation {j} is malformed: {exc}") from None
        doc.systems.append(sysm)

    validate(doc)
    return doc


def loads(text: str) -> TabDoc:
    try:
        return from_json(json.loads(text))
    except json.JSONDecodeError as exc:
        raise TabError(f"not valid JSON: {exc}") from None


def validate(doc: TabDoc) -> TabDoc:
    """Refuse a document that would draw nonsense.

    Both the deterministic parser and the model fallback come through here, which
    is the point: the model normalises layout, it is never trusted to be right.
    """
    if not doc.tuning:
        raise TabError("tuning is empty")
    for t in doc.tuning:
        if not _PITCH_RE.match(t):
            raise TabError(f"{t!r} is not a pitch like 'E4' or 'Bb2'")
    if not 0 <= doc.capo <= 12:
        raise TabError(f"capo {doc.capo} is out of range")
    if not doc.systems:
        raise TabError("the document has no systems")

    rows = len(doc.tuning)
    for i, sysm in enumerate(doc.systems):
        where = f"system {i}"
        if not sysm.events:
            raise TabError(f"{where} has no events")
        last = -1
        for ev in sysm.events:
            if not 0 <= ev.string < rows:
                raise TabError(
                    f"{where}: string {ev.string} is outside the {rows} the "
                    f"tuning declares")
            if ev.fret == MUTED:
                if ev.tech != "x":
                    raise TabError(
                        f"{where}: a fretless note must be a muted one (tech 'x')")
            elif not 0 <= ev.fret <= MAX_FRET:
                raise TabError(f"{where}: fret {ev.fret} is out of range")
            if ev.col < 0:
                raise TabError(f"{where}: negative column {ev.col}")
            if ev.tech and ev.tech not in TECHNIQUES:
                raise TabError(f"{where}: unknown technique {ev.tech!r}")
            if ev.col < last:
                raise TabError(f"{where}: events are not ordered by column")
            last = ev.col
        span = max(e.col for e in sysm.events)
        if sysm.width <= span:
            sysm.width = span + 1
    return doc
