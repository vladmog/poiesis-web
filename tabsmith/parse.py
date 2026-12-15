"""Read ASCII guitar tab into a `TabDoc`, and say how sure it is.

The shape this parser recognises is the one the format has settled on regardless
of where it was typed: a run of consecutive lines, each an optional string-name
prefix followed by a body of dashes with fret numbers laid into it, with the
columns of the lines in a run meaning the same instants.

    e|---0-----2---|
    B|-----1-------|

The parser is deliberately conservative. Anything it cannot account for lowers a
confidence score rather than being guessed at, and a low score is what sends a
page to the model fallback instead. That way the cheap path stays honest and the
expensive path is only paid for when it is needed.
"""
from __future__ import annotations

import re
from typing import List, Optional, Sequence, Tuple

from .model import (BASS_TUNING, MUTED, STANDARD_TUNING, TECHNIQUES,
                    Annotation, Event, System, TabDoc, validate)

# The characters that can legitimately sit in a tab line's body.
_BODY_CHARS = set("-0123456789|" + TECHNIQUES + "()<>[]*. +")

# `e|`, `E |`, `A:`, `g` - a string name and the divider that follows it.
_PREFIX_RE = re.compile(r"^\s*([A-Ga-g][#b]?)?\s*([|:])")

# Semitones above C for a bare letter, so a prefix row can be given an octave.
_LETTER = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}

# The top string's octave, by how many rows the system has. A prefix names a
# letter but never an octave, and the letter alone cannot tell a guitar's low E
# from its high one - the row count and the descent do.
_TOP_OCTAVE = {4: 2, 5: 2, 6: 4, 7: 4, 8: 4}

# Two adjacent digits are read as one fret only if the result is a fret a real
# instrument has. `27` is not a 27th fret, it is a 2 and a 7 played in sequence.
# (`model.MAX_FRET` stays looser: it is what a document may *contain*, not what
# this reader is willing to infer from ambiguous spacing.)
_COMBINE_MAX = 24

# A line is only tab if dashes dominate it; prose never looks like this.
_MIN_DASH_RATIO = 0.4
_MIN_BODY_LEN = 6

# Chord symbols that may sit above a system.
_CHORD_RE = re.compile(
    r"^[A-G][#b]?(?:maj|min|m|M|dim|aug|sus|add)?\d*(?:/[A-G][#b]?)?$")

_SECTION_RE = re.compile(
    r"^\[?\s*(intro|verse|chorus|bridge|solo|outro|riff|pre-?chorus|interlude)"
    r"[\s\d:.]*\]?$", re.I)


def _split_prefix(line: str) -> Tuple[str, str, int]:
    """Return (note name, body, where the body starts).

    A tab line usually names its string. When it does not, the body simply starts
    at the first character, and the tuning falls back to standard.
    """
    m = _PREFIX_RE.match(line)
    if m:
        return (m.group(1) or ""), line[m.end():], m.end()
    return "", line, 0


def _is_tab_line(line: str) -> bool:
    _, body, _ = _split_prefix(line)
    if len(body.strip()) < _MIN_BODY_LEN:
        return False
    dashes = body.count("-")
    solid = [c for c in body if not c.isspace()]
    if not solid:
        return False
    if dashes / len(solid) < _MIN_DASH_RATIO:
        return False
    return all(c in _BODY_CHARS or c.isspace() for c in solid)


def _group_lines(lines: Sequence[str]) -> List[List[int]]:
    """Consecutive tab lines, grouped into systems by the gaps between them."""
    groups: List[List[int]] = []
    run: List[int] = []
    for i, line in enumerate(lines):
        if _is_tab_line(line):
            run.append(i)
        else:
            # A single blank line inside a group is a typo, not a boundary; but
            # anything with words in it really does end the system.
            if run and line.strip():
                groups.append(run)
                run = []
            elif run and not line.strip():
                groups.append(run)
                run = []
    if run:
        groups.append(run)
    return [g for g in groups if len(g) >= 2]


def _split_run(digits: str) -> Tuple[List[Tuple[int, int]], bool]:
    """Turn a run of digits into the notes it means, and say whether that is sure.

    This is the one genuine ambiguity in ASCII tab. Nothing separates the two
    digits of a twelfth fret from a 1 and a 2 played back to back, so the reading
    has to come from convention and plausibility:

    - one digit is one fret, always;
    - two digits are one fret if that is a fret an instrument actually has, and
      a leading zero rules it out (`05` is a 0 then a 5, never a fifth fret);
    - three or more cannot be a single fret, so they are single-digit notes -
      which is usually right, because dense runs are how that pattern arises,
      but it is a guess and it says so.

    An unsure reading lowers the document's confidence, which is what sends a
    page to the model rather than quietly drawing the wrong notes.
    """
    if len(digits) == 1:
        return [(0, int(digits))], True
    if len(digits) == 2:
        if digits[0] != "0" and int(digits) <= _COMBINE_MAX:
            return [(0, int(digits))], True
        return [(0, int(digits[0])), (1, int(digits[1]))], True
    return [(k, int(ch)) for k, ch in enumerate(digits)], False


def _read_row(body: str, row: int, out: List[Event],
              ambiguous: List[int]) -> Tuple[int, int]:
    """Pull every fret number out of one line's body.

    Returns (characters accounted for, characters seen), which is what the
    confidence score is built from.
    """
    seen = accounted = 0
    i = 0
    n = len(body)
    while i < n:
        c = body[i]
        if c.isspace():
            i += 1
            continue
        seen += 1
        if c.isdigit():
            j = i
            while j < n and body[j].isdigit():
                j += 1
            digits = body[i:j]
            seen += (j - i) - 1
            accounted += j - i
            tech = None
            k = i - 1
            while k >= 0 and body[k] == " ":
                k -= 1
            if k >= 0 and body[k] in TECHNIQUES:
                tech = body[k]
            frets, sure = _split_run(digits)
            for offset, fret in frets:
                out.append(Event(col=i + offset, string=row,
                                 tech=tech if offset == 0 else None, fret=fret))
            if not sure:
                ambiguous[0] += 1
            i = j
            continue
        if c in "xX":
            out.append(Event(col=i, string=row, fret=MUTED, tech="x"))
            accounted += 1
        elif c in "-|" or c in TECHNIQUES or c in "()<>[]*. +":
            accounted += 1
        i += 1
    return accounted, seen


def _annotations_above(lines: Sequence[str], start: int) -> List[Annotation]:
    """Chord symbols or a section mark on the line just above a system."""
    out: List[Annotation] = []
    if start == 0:
        return out
    line = lines[start - 1]
    if not line.strip() or _is_tab_line(line):
        return out
    # A line that is only a section mark belongs to `_label_above`; returning it
    # here as well would draw the same word twice.
    if _SECTION_RE.match(line.strip()):
        return out
    for m in re.finditer(r"\S+", line):
        tok = m.group(0)
        if _CHORD_RE.match(tok) or _SECTION_RE.match(tok):
            out.append(Annotation(col=m.start(), text=tok))
    # A line of prose is not an annotation row; all-or-nothing keeps lyrics and
    # commentary from being scattered across the drawing as fake chord symbols.
    if len(out) != len(line.split()):
        return []
    return out


def _label_above(lines: Sequence[str], start: int) -> Optional[str]:
    for k in range(max(0, start - 3), start):
        s = lines[k].strip()
        if _SECTION_RE.match(s):
            return s.strip("[]").strip()
    return None


def parse(text: str) -> Tuple[TabDoc, float]:
    """Read every system in `text`. Returns the document and a confidence."""
    lines = text.replace("\t", "    ").splitlines()
    groups = _group_lines(lines)

    doc = TabDoc(method="parse")
    ambiguous = [0]
    accounted = seen = 0
    row_counts: List[int] = []
    tuning: List[str] = []

    for group in groups:
        prefixes = [_split_prefix(lines[i]) for i in group]
        # Bodies must share an origin for their columns to mean one instant.
        offset = max(p[2] for p in prefixes)
        sysm = System(label=_label_above(lines, group[0]),
                      annotations=_annotations_above(lines, group[0]))
        names: List[str] = []
        for row, (name, _body, start) in enumerate(prefixes):
            body = lines[group[row]][offset:]
            names.append(name)
            a, s = _read_row(body, row, sysm.events, ambiguous)
            accounted += a
            seen += s
        if not sysm.events:
            continue
        sysm.events.sort(key=lambda e: (e.col, e.string))
        sysm.width = max(e.col for e in sysm.events) + 1
        row_counts.append(len(group))
        if not tuning and all(names):
            tuning = _pitches_from_names(names)
        doc.systems.append(sysm)

    if tuning and all(tuning) and len(tuning) in (4, 5, 6, 7, 8):
        doc.tuning = tuning
    elif row_counts:
        rows = max(set(row_counts), key=row_counts.count)
        doc.tuning = _default_tuning(rows)

    doc.confidence = _score(accounted, seen, row_counts, ambiguous[0],
                            doc.event_count)
    return doc, doc.confidence


def _pitches_from_names(names: Sequence[str]) -> List[str]:
    """Turn prefix letters, read top row down, into pitches.

    A tab line says `E` but never says *which* E, so the octave has to be
    reasoned out. Strings are printed highest first, so walking down and taking
    the highest octave that still falls below the string above it recovers the
    real tuning - and does so for drop D, DADGAD, open G or a five-string bass
    without any of them being listed anywhere.
    """
    top = _TOP_OCTAVE.get(len(names), 4)
    out: List[str] = []
    prev: Optional[int] = None
    for name in names:
        letter = name.upper()[:1]
        if letter not in _LETTER:
            return []
        step = _LETTER[letter] + (1 if "#" in name else 0) - (1 if "b" in name else 0)
        if prev is None:
            octave = top
        else:
            # The highest octave that keeps the strings descending.
            octave = (prev - step - 1) // 12
        pitch = step + 12 * octave
        if prev is not None and pitch >= prev:
            return []
        out.append(f"{name[:1].upper()}{name[1:2] if name[1:2] in '#b' else ''}{octave}")
        prev = pitch
    return out


def _default_tuning(rows: int) -> List[str]:
    """Standard tuning for the row count actually seen, printed high to low."""
    if rows == 6:
        return list(STANDARD_TUNING)
    if rows == 4:                       # bass
        return list(BASS_TUNING)
    if rows == 5:                       # five-string bass, low B added
        return list(BASS_TUNING) + ["B0"]
    if rows == 7:                       # seven-string guitar, low B added
        return list(STANDARD_TUNING) + ["B1"]
    if rows < 4:
        return list(STANDARD_TUNING[:rows])
    return list(STANDARD_TUNING) + ["B1"] * (rows - 6)


def _score(accounted: int, seen: int, row_counts: Sequence[int],
           ambiguous: int = 0, events: int = 0) -> float:
    """How much of what was read was understood, and was it shaped consistently."""
    if not seen or not row_counts:
        return 0.0
    coverage = accounted / seen
    # Systems that disagree about how many strings the instrument has mean the
    # grouping is wrong, which matters more than a few stray characters.
    consistent = len(set(row_counts)) == 1
    plausible = all(4 <= r <= 8 for r in row_counts)
    score = coverage
    if not consistent:
        score *= 0.6
    if not plausible:
        score *= 0.5
    if ambiguous and events:
        # Each guessed run costs more than a stray character would: it is a note
        # that may be wrong, not a mark that was merely not understood.
        score *= max(0.0, 1.0 - 3.0 * ambiguous / events)
    return round(min(1.0, score), 4)


def parse_strict(text: str) -> TabDoc:
    """Parse and validate, for callers that want an exception rather than a score."""
    doc, _ = parse(text)
    return validate(doc)
