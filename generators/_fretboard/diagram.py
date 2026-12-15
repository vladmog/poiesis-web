"""Legible, single-pen scale diagrams with measured text and clear note markers.

Columns represent frets rather than physical scale length. A diagram may use
several consecutive fret windows when that makes its labels substantially
larger. All geometry, including gaps behind labels, is real plotter geometry.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

from . import geom, pitch, stroke_text as st

RADIUS = 0.32
GUTTER = 1.05
MAX_CELL_IN = 0.55
MIN_LABEL_IN = 0.055


@dataclass
class Diagram:
    polylines: list
    markers: list
    string_lines: list
    text_boxes: list
    panels: list
    cell_in: float
    position_marks: list


def _text_shape(text):
    paths = st.text(text, 0, 0, 1)
    return paths, geom.bbox(paths)


def compose(p, ctx):
    tuning = (["E2", "A2", "D3", "G3", "B3", "E4"]
              if p.instrument == "guitar" else ["E1", "A1", "D2", "G2"])
    if p.kind == "chord":
        notes = pitch.chord_notes(p.root, p.chord)
        heading = f"{p.root} {pitch.CHORD_TYPES[p.chord]['name']}"
    else:
        notes = pitch.scale_notes(p.root, p.scale)
        heading = f"{p.root} {pitch.SCALES[p.scale]['name']}"
    by_class = {(pitch.get_note_index(p.root) + pitch.INTERVALS[iv]) % 12:
                (iv, name) for iv, name in notes}

    first = int(p.first_fret)
    # Zero is an open string, not an additional fret. A shifted window counts
    # exactly the requested number of fretted positions.
    last = first + int(p.frets) - (1 if first else 0)
    frets = list(range(first, last + 1))
    width, height = ctx.width - 2 * p.margin, ctx.height - 2 * p.margin
    if min(width, height) <= 0:
        raise ValueError("Margins leave no room for the fretboard. Reduce the margin or enlarge the region.")

    strings = len(tuning)
    # Position cues have their own lane below the notes and optional numbers.
    panel_height = strings + (0.65 if p.fret_numbers else 0.2)
    heading_height = 1.5 if p.title else 0
    options = []
    for rows in range(1, min(8, len(frets)) + 1):
        columns = math.ceil(len(frets) / rows)
        diagram_w = GUTTER + columns + 0.15
        diagram_h = heading_height + rows * panel_height + (rows - 1) * 0.8
        cell = min(width / diagram_w, height / diagram_h, MAX_CELL_IN)
        options.append((cell, rows, columns, diagram_w, diagram_h))
    single, best = options[0], max(options, key=lambda o: (o[0], -o[1]))
    chosen = single if best[0] < single[0] * 1.2 else next(
        o for o in options if o[0] >= best[0] * 0.95)
    cell, rows, columns, diagram_w, diagram_h = chosen

    # Use one note-label size for the whole chart, constrained by actual glyph
    # geometry. This also handles flat, sharp and double-accidental spellings.
    label_size = 0.32
    if p.label != "none":
        for iv, name in notes:
            _, box = _text_shape(iv if p.label == "degree" else name)
            half_diagonal = math.hypot(box[2] - box[0], box[3] - box[1]) / 2
            label_size = min(label_size, RADIUS * 0.80 / max(half_diagonal, 1e-9))
    if cell * (label_size if p.label != "none" else 0.32) < MIN_LABEL_IN:
        raise ValueError("This fretboard is too dense for the region. Show fewer frets, reduce the margin, or enlarge the region.")

    origin_x = p.margin + (width - diagram_w * cell) / 2
    origin_y = p.margin + (height - diagram_h * cell) / 2
    paths, markers, string_lines, text_boxes, panels, position_marks = [], [], [], [], [], []

    def place_lines(lines):
        return geom.translate(geom.scale(lines, cell), origin_x, origin_y)

    def add_text(value, x, y, size, role, max_width, centered=True, marker=None,
                 max_height=None):
        raw, box = _text_shape(value)
        size = min(size, max_width / max(box[2] - box[0], 1e-9))
        if max_height is not None:
            size = min(size, max_height / max(box[3] - box[1], 1e-9))
        dx = x - ((box[0] + box[2]) / 2 if centered else box[0]) * size
        dy = y - (box[1] + box[3]) / 2 * size
        drawn = place_lines(geom.translate(geom.scale(raw, size), dx, dy))
        paths.extend(drawn)
        text_boxes.append({"role": role, "text": value, "box": geom.bbox(drawn),
                           "marker": marker})

    if p.title:
        add_text(heading, 0, 0.33, 0.56, "title", diagram_w, centered=False,
                 max_height=0.56)
        add_text(f"{p.instrument.upper()}  /  FRETS {first}-{last}",
                 0, 0.96, 0.23, "subtitle", diagram_w, centered=False,
                 max_height=0.23)

    # Balanced consecutive windows keep the last row from becoming an orphan.
    counts = [len(frets) // rows + (i < len(frets) % rows) for i in range(rows)]
    consumed = 0
    for panel_index, count in enumerate(counts):
        window = frets[consumed:consumed + count]
        consumed += count
        top = heading_height + panel_index * (panel_height + 0.8) + 0.4
        bottom = top + strings - 1
        start = GUTTER + (1 if window[0] == 0 else 0)
        end = GUTTER + count
        panels.append({"first": window[0], "last": window[-1], "count": count})

        # Frets are evenly spaced reference columns; only the nut is doubled.
        for col in range(1 if window[0] == 0 else 0, count + 1):
            x = GUTTER + col
            paths.extend(place_lines([geom.line(x, top, x, bottom)]))
        if window[0] == 0:
            paths.extend(place_lines([geom.line(start - 0.07, top, start - 0.07, bottom)]))

        for row, open_pitch in enumerate(reversed(tuning)):
            y = top + row
            add_text(open_pitch, GUTTER * 0.38, y, 0.28, "tuning", GUTTER * 0.72)
            gaps = []
            for col, fret in enumerate(window):
                pc = (pitch.midi_of(open_pitch) + fret) % 12
                if pc not in by_class:
                    continue
                iv, name = by_class[pc]
                label = "" if p.label == "none" else iv if p.label == "degree" else name
                x = GUTTER + col + 0.5
                root = iv == "1"
                outline = (geom.rect(x - RADIUS, y - RADIUS, 2 * RADIUS, 2 * RADIUS)
                           if root else geom.circle(x, y, RADIUS))
                paths.extend(place_lines([outline]))
                marker_index = len(markers)
                markers.append({"panel": panel_index, "row": row, "fret": fret,
                                "pitch_class": pc, "interval": iv, "label": label,
                                "root": root, "center": (origin_x + x * cell, origin_y + y * cell),
                                "radius": RADIUS * cell,
                                "box": geom.bbox(place_lines([outline]))})
                if label:
                    add_text(label, x, y, label_size, "note", 2 * RADIUS,
                             marker=marker_index)
                gaps.append((x - RADIUS - 0.06, x + RADIUS + 0.06))
            lines = place_lines(geom.gapped_line(start, end, y, gaps))
            paths.extend(lines)
            string_lines.extend(lines)

        if p.fret_numbers:
            for col, fret in enumerate(window):
                add_text(str(fret), GUTTER + col + 0.5, bottom + 0.75,
                         0.25, "fret", 0.72)

        # Side-of-neck landmarks survive a note-filled diagram. Straight
        # strokes also plot cleanly without looking like extra note circles.
        for col, fret in enumerate(window):
            if fret <= 0 or fret % 12 not in (0, 3, 5, 7, 9):
                continue
            x = GUTTER + col + 0.5
            y = bottom + (1.03 if p.fret_numbers else 0.58)
            count = 2 if fret % 12 == 0 else 1
            drawn = place_lines([geom.line(x - 0.22, y + i * 0.12,
                                          x + 0.22, y + i * 0.12)
                                 for i in range(count)])
            paths.extend(drawn)
            position_marks.append({"panel": panel_index, "fret": fret,
                                   "lines": drawn, "box": geom.bbox(drawn)})

    return Diagram(paths, markers, string_lines, text_boxes, panels, cell, position_marks)
