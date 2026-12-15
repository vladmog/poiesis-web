"""Notes, intervals, scales, chords and where they sit on a neck.

String order is low to high: STRING_ROOTS[0] is the
low E. ASCII tab prints the opposite way round, highest string on the top row.
That flip is real and easy to get silently backwards, so it lives in exactly one
named place - `tabdoc.printed_to_pitch_order` - and nowhere else.
"""
from __future__ import annotations

from typing import Dict, List, Optional, Sequence, Tuple

CHROMATIC_NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
FLAT_NOTES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
NOTE_LETTERS = ["C", "D", "E", "F", "G", "A", "B"]
LETTER_SEMITONES = [0, 2, 4, 5, 7, 9, 11]
FLAT_KEYS = ["F", "Bb", "Eb", "Ab", "Db", "Gb"]

# Low to high, as the fretboard app has them.
STANDARD_TUNING = ["E", "A", "D", "G", "B", "E"]
STRING_ROOTS = [4, 9, 2, 7, 11, 4]
STRING_MIDI_BASES = [40, 45, 50, 55, 59, 64]

BASS_TUNING = ["E", "A", "D", "G"]
BASS_MIDI_BASES = [28, 33, 38, 43]

INTERVALS: Dict[str, int] = {
    "1": 0, "b2": 1, "2": 2, "b3": 3, "3": 4, "4": 5, "b5": 6, "5": 7,
    "#5": 8, "b6": 8, "6": 9, "bb7": 9, "b7": 10, "7": 11, "#4": 6,
    "b9": 1, "9": 2, "#9": 3, "11": 5, "#11": 6, "13": 9, "b13": 8,
}

SCALES: Dict[str, Dict] = {
    "major": {"name": "Major", "intervals": ["1", "2", "3", "4", "5", "6", "7"]},
    "natural_minor": {"name": "Natural Minor",
                      "intervals": ["1", "2", "b3", "4", "5", "b6", "b7"]},
    "harmonic_minor": {"name": "Harmonic Minor",
                       "intervals": ["1", "2", "b3", "4", "5", "b6", "7"]},
    "melodic_minor": {"name": "Melodic Minor",
                      "intervals": ["1", "2", "b3", "4", "5", "6", "7"]},
    "pentatonic_major": {"name": "Major Pentatonic",
                         "intervals": ["1", "2", "3", "5", "6"]},
    "pentatonic_minor": {"name": "Minor Pentatonic",
                         "intervals": ["1", "b3", "4", "5", "b7"]},
    "blues": {"name": "Blues", "intervals": ["1", "b3", "4", "b5", "5", "b7"]},
    "dorian": {"name": "Dorian", "intervals": ["1", "2", "b3", "4", "5", "6", "b7"]},
    "phrygian": {"name": "Phrygian",
                 "intervals": ["1", "b2", "b3", "4", "5", "b6", "b7"]},
    "lydian": {"name": "Lydian", "intervals": ["1", "2", "3", "#4", "5", "6", "7"]},
    "mixolydian": {"name": "Mixolydian",
                   "intervals": ["1", "2", "3", "4", "5", "6", "b7"]},
    "locrian": {"name": "Locrian",
                "intervals": ["1", "b2", "b3", "4", "b5", "b6", "b7"]},
}

CHORD_TYPES: Dict[str, Dict] = {
    "maj": {"name": "Major", "symbol": "", "intervals": ["1", "3", "5"]},
    "min": {"name": "Minor", "symbol": "m", "intervals": ["1", "b3", "5"]},
    "dim": {"name": "Diminished", "symbol": "dim", "intervals": ["1", "b3", "b5"]},
    "aug": {"name": "Augmented", "symbol": "aug", "intervals": ["1", "3", "#5"]},
    "maj7": {"name": "Major 7th", "symbol": "maj7", "intervals": ["1", "3", "5", "7"]},
    "min7": {"name": "Minor 7th", "symbol": "m7", "intervals": ["1", "b3", "5", "b7"]},
    "7": {"name": "Dominant 7th", "symbol": "7", "intervals": ["1", "3", "5", "b7"]},
    "dim7": {"name": "Diminished 7th", "symbol": "dim7",
             "intervals": ["1", "b3", "b5", "bb7"]},
    "min7b5": {"name": "Half-Diminished", "symbol": "m7b5",
               "intervals": ["1", "b3", "b5", "b7"]},
    "sus2": {"name": "Suspended 2nd", "symbol": "sus2", "intervals": ["1", "2", "5"]},
    "sus4": {"name": "Suspended 4th", "symbol": "sus4", "intervals": ["1", "4", "5"]},
}


def get_note_index(note: str) -> int:
    """The pitch class of a note name, however it is spelled."""
    if note in CHROMATIC_NOTES:
        return CHROMATIC_NOTES.index(note)
    if note in FLAT_NOTES:
        return FLAT_NOTES.index(note)
    letter = note[:1].upper()
    if letter not in NOTE_LETTERS:
        return 0
    semitone = LETTER_SEMITONES[NOTE_LETTERS.index(letter)]
    for ch in note[1:]:
        if ch == "#":
            semitone += 1
        elif ch == "b":
            semitone -= 1
    return semitone % 12


def get_note_name(index: int, prefer_flat: bool = False) -> str:
    table = FLAT_NOTES if prefer_flat else CHROMATIC_NOTES
    return table[index % 12]


def split_pitch(pitch: str) -> Tuple[str, Optional[int]]:
    """`'Bb2'` -> `('Bb', 2)`. An octave is optional."""
    i = 1
    while i < len(pitch) and pitch[i] in "#b":
        i += 1
    name, rest = pitch[:i], pitch[i:]
    if rest and (rest.lstrip("-").isdigit()):
        return name, int(rest)
    return name, None


def midi_of(pitch: str) -> int:
    """MIDI number of a pitch like `E2`. C4 is 60, so C-1 is 0."""
    name, octave = split_pitch(pitch)
    return get_note_index(name) + 12 * ((0 if octave is None else octave) + 1)


def get_note_at(string_index: int, fret: int,
                roots: Sequence[int] = STRING_ROOTS) -> int:
    """Pitch class sounding at a fret. `string_index` is low to high."""
    return (roots[string_index] + fret) % 12


def get_octave_at(string_index: int, fret: int,
                  bases: Sequence[int] = STRING_MIDI_BASES) -> int:
    return (bases[string_index] + fret) // 12 - 1


def fret_to_pitch(open_pitch: str, fret: int) -> str:
    """The pitch sounding `fret` frets up from an open string."""
    midi = midi_of(open_pitch) + fret
    return f"{get_note_name(midi % 12)}{midi // 12 - 1}"


def spell_note_for_degree(note_index: int, degree_letter: str) -> str:
    """Spell a pitch class as the given letter, so a key reads correctly.

    This is what makes F major print Bb rather than A#: the fourth degree of F
    must be some kind of B, and the accidental follows from that.
    """
    natural = LETTER_SEMITONES[NOTE_LETTERS.index(degree_letter)]
    diff = (note_index - natural) % 12
    if diff == 0:
        return degree_letter
    if diff == 1:
        return degree_letter + "#"
    if diff == 11:
        return degree_letter + "b"
    if diff == 2:
        return degree_letter + "##"
    if diff == 10:
        return degree_letter + "bb"
    return get_note_name(note_index, diff > 6)


def scale_notes(root: str, scale: str = "major") -> List[Tuple[str, str]]:
    """(interval, spelled note) for each degree of a scale in a key."""
    if scale not in SCALES:
        raise KeyError(f"unknown scale {scale!r}")
    root_index = get_note_index(root)
    root_letter = root[:1].upper()
    start = NOTE_LETTERS.index(root_letter)
    out: List[Tuple[str, str]] = []
    for i, iv in enumerate(SCALES[scale]["intervals"]):
        idx = (root_index + INTERVALS[iv]) % 12
        # A seven-note scale uses each letter once; anything else falls back to
        # the plainer spelling, because it has no one letter per degree.
        if len(SCALES[scale]["intervals"]) == 7:
            out.append((iv, spell_note_for_degree(idx, NOTE_LETTERS[(start + i) % 7])))
        else:
            out.append((iv, get_note_name(idx, root in FLAT_KEYS or "b" in root)))
    return out


def chord_notes(root: str, quality: str = "maj") -> List[Tuple[str, str]]:
    if quality not in CHORD_TYPES:
        raise KeyError(f"unknown chord type {quality!r}")
    root_index = get_note_index(root)
    flat = root in FLAT_KEYS or "b" in root
    return [(iv, get_note_name((root_index + INTERVALS[iv]) % 12, flat))
            for iv in CHORD_TYPES[quality]["intervals"]]


def positions_for(pitch_classes: Sequence[int], tuning: Sequence[str],
                  frets: int = 15) -> List[Tuple[int, int, int]]:
    """Every (string, fret, pitch class) where one of these notes lies.

    `tuning` is open-string pitches, **low to high**, and `string` indexes it the
    same way. This is the one call a scale or chord generator needs to get from
    theory to somewhere to put a dot.
    """
    wanted = {p % 12 for p in pitch_classes}
    out: List[Tuple[int, int, int]] = []
    for s, open_pitch in enumerate(tuning):
        base = midi_of(open_pitch)
        for f in range(frets + 1):
            pc = (base + f) % 12
            if pc in wanted:
                out.append((s, f, pc))
    return out


def interval_of(pitch_class: int, root: str) -> Optional[str]:
    """Name the interval from `root` to a pitch class, if it has a plain one."""
    semis = (pitch_class - get_note_index(root)) % 12
    for name in ("1", "b2", "2", "b3", "3", "4", "b5", "5", "b6", "6", "b7", "7"):
        if INTERVALS[name] == semis:
            return name
    return None
