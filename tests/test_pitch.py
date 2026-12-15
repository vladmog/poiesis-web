"""The music theory ported from the fretboard app."""
import sys
import pathlib

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "generators"))

from _fretboard import pitch, tabdoc                                # noqa: E402


class TestNotesOnTheNeck:
    def test_fifth_fret_of_the_low_e_is_a(self):
        assert pitch.fret_to_pitch("E2", 5) == "A2"

    def test_twelfth_fret_is_an_octave_up(self):
        assert pitch.fret_to_pitch("E2", 12) == "E3"

    def test_middle_c_is_midi_60(self):
        assert pitch.midi_of("C4") == 60

    def test_the_open_strings_match_their_midi_bases(self):
        for i, p in enumerate(["E2", "A2", "D3", "G3", "B3", "E4"]):
            assert pitch.midi_of(p) == pitch.STRING_MIDI_BASES[i]


class TestSpelling:
    """The reason the port keeps `spell_note_for_degree` rather than a lookup."""

    def test_c_major_has_no_accidentals(self):
        assert [n for _, n in pitch.scale_notes("C", "major")] == list("CDEFGAB")

    def test_f_major_spells_b_flat_not_a_sharp(self):
        names = [n for _, n in pitch.scale_notes("F", "major")]
        assert "Bb" in names and "A#" not in names

    def test_g_major_spells_f_sharp(self):
        names = [n for _, n in pitch.scale_notes("G", "major")]
        assert "F#" in names and "Gb" not in names

    def test_each_letter_is_used_once_in_a_seven_note_scale(self):
        for root in ("C", "F", "G", "D", "Bb", "Eb"):
            letters = [n[0] for _, n in pitch.scale_notes(root, "major")]
            assert len(set(letters)) == 7, root


class TestChords:
    def test_a_minor_seventh(self):
        assert [n for _, n in pitch.chord_notes("A", "min7")] == ["A", "C", "E", "G"]

    def test_a_major_triad(self):
        assert [n for _, n in pitch.chord_notes("C", "maj")] == ["C", "E", "G"]

    def test_an_unknown_quality_is_an_error(self):
        with pytest.raises(KeyError):
            pitch.chord_notes("C", "nonesuch")


class TestPositions:
    def test_the_open_a_string_is_found_at_fret_zero(self):
        tuning = ["E2", "A2", "D3", "G3", "B3", "E4"]
        found = pitch.positions_for([pitch.get_note_index("A")], tuning, 5)
        assert (1, 0, 9) in found

    def test_intervals_are_named_from_the_root(self):
        assert pitch.interval_of(pitch.get_note_index("E"), "C") == "3"
        assert pitch.interval_of(pitch.get_note_index("G"), "C") == "5"


class TestStringOrder:
    """The one flip in the codebase, and the reason it has its own function."""

    def test_the_top_printed_row_is_the_highest_string(self):
        # A tab prints the high E first; pitch.py calls the low E string 0.
        assert tabdoc.printed_to_pitch_order(0, 6) == 5
        assert tabdoc.printed_to_pitch_order(5, 6) == 0

    def test_it_is_its_own_inverse(self):
        for strings in (4, 5, 6, 7):
            for i in range(strings):
                back = tabdoc.printed_to_pitch_order(
                    tabdoc.printed_to_pitch_order(i, strings), strings)
                assert back == i

    def test_bass_flips_over_four_rows_not_six(self):
        assert tabdoc.printed_to_pitch_order(0, 4) == 3

    def test_a_row_outside_the_instrument_is_an_error(self):
        with pytest.raises(IndexError):
            tabdoc.printed_to_pitch_order(6, 6)
