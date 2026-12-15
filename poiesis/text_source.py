"""Turn a text file into plottable geometry.

Text is laid out with a Hershey single-stroke font and emitted as polylines in
inches, y increasing downward - the same representation SVG input produces, so
everything downstream is shared.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple

from . import hershey
from .geometry import Polyline

ALIGN_LEFT, ALIGN_CENTER, ALIGN_RIGHT = "left", "center", "right"


@dataclass
class TextOptions:
    font: str = hershey.DEFAULT_FONT
    size_in: float = 0.25          # cap height, inches
    letter_spacing: float = 0.0    # extra inches between glyphs
    word_spacing: float = 1.0      # multiplier on the space glyph's width
    line_spacing: float = 1.6      # multiplier on cap height
    align: str = ALIGN_LEFT
    wrap_width_in: Optional[float] = None   # None = never wrap, honour \n only
    tab_width: int = 4
    weight: str = "regular"
    hatch: str = "parallel"
    hatch_angle: float = 0.
    hatch_spacing_mm: float = .5
    spiral_center_x: float = .5
    spiral_center_y: float = .5

    def face(self):
        if self.font == "Helvetica":
            from . import block_text
            if self.weight not in ("regular","bold") or self.hatch not in ("parallel","spiral"):
                raise ValueError("Invalid block text weight or hatch pattern")
            if not (.05 <= self.hatch_spacing_mm <= 25 and -180 <= self.hatch_angle <= 180
                    and 0 <= self.spiral_center_x <= 1 and 0 <= self.spiral_center_y <= 1):
                raise ValueError("Invalid block text hatch settings")
            return block_text.font(self.weight)
        return hershey.load(self.font)

    @classmethod
    def from_dict(cls, d: Dict) -> "TextOptions":
        known = {f: d[f] for f in cls.__dataclass_fields__ if f in d and d[f] is not None}
        return cls(**known)


@dataclass
class LaidOutText:
    polylines: List[Polyline]
    line_count: int
    width_in: float
    height_in: float
    overflowed: bool = False   # a single word was too wide to wrap


def _glyph_advance(font: hershey.HersheyFont, ch: str, unit: float, opts: TextOptions) -> float:
    g = font.glyph(ch)
    if g is None:
        return 0.0
    adv = g.width * unit
    if ch == " ":
        adv *= opts.word_spacing
    return adv + opts.letter_spacing


def measure(text: str, font: hershey.HersheyFont, unit: float, opts: TextOptions) -> float:
    return sum(_glyph_advance(font, ch, unit, opts) for ch in text)


def _wrap(line: str, font, unit: float, opts: TextOptions) -> List[str]:
    """Greedy word wrap. A word wider than the column is left to overflow."""
    if not opts.wrap_width_in or opts.wrap_width_in <= 0:
        return [line]
    width = opts.wrap_width_in
    # measure() sums per-glyph advances, so a line's width is exactly the sum
    # of its words' widths plus the spaces. Carrying that sum keeps wrapping
    # linear; re-measuring the whole accumulated line per word made choosing a
    # column width quadratic in the length of the text.
    space = _glyph_advance(font, " ", unit, opts)
    out: List[str] = []
    cur = ""
    cur_w = 0.0
    for word in line.split(" "):
        word_w = measure(word, font, unit, opts)
        trial_w = word_w if not cur else cur_w + space + word_w
        if trial_w <= width or not cur:
            cur = word if not cur else cur + " " + word
            cur_w = trial_w
        else:
            out.append(cur)
            cur, cur_w = word, word_w
    out.append(cur)
    return out


def _split_and_wrap(text: str, font, unit: float, opts: TextOptions) -> List[str]:
    """Honour the text's own newlines, then wrap each of those to the column."""
    raw_lines = text.replace("\t", " " * opts.tab_width).replace("\r\n", "\n").replace("\r", "\n").split("\n")
    lines: List[str] = []
    for raw in raw_lines:
        lines.extend(_wrap(raw, font, unit, opts))
    return lines


def measure_block(text: str, opts: Optional[TextOptions] = None) -> Tuple[float, float, int]:
    """Size of the laid-out text without building any glyph strokes.

    Choosing a column width means laying the text out many times over. The
    wrap-and-measure pass is cheap; generating strokes is roughly all of the
    cost of render(), so the search runs on this and renders once at the end.
    """
    opts = opts or TextOptions()
    font = opts.face()
    unit = opts.size_in / font.cap_height if font.cap_height else 0.0
    lines = _split_and_wrap(text, font, unit, opts)
    widths = [measure(l, font, unit, opts) for l in lines]
    width = max(widths) if widths else 0.0
    height = (len(lines) - 1) * opts.size_in * opts.line_spacing + opts.size_in if lines else 0.0
    return width, height, len(lines)


def widest_word(text: str, opts: Optional[TextOptions] = None) -> float:
    """The narrowest column that does not force a word to overflow it."""
    opts = opts or TextOptions()
    font = opts.face()
    unit = opts.size_in / font.cap_height if font.cap_height else 0.0
    words = text.replace("\t", " ").replace("\r\n", "\n").replace("\r", "\n").replace("\n", " ").split(" ")
    return max((measure(w, font, unit, opts) for w in words if w), default=0.0)


def render(text: str, opts: Optional[TextOptions] = None) -> LaidOutText:
    """Lay out `text` and return polylines in inches."""
    opts = opts or TextOptions()
    font = opts.face()

    # Font units -> inches, such that the cap height is exactly size_in.
    unit = opts.size_in / font.cap_height if font.cap_height else 0.0
    line_height = opts.size_in * opts.line_spacing

    lines = _split_and_wrap(text, font, unit, opts)

    widths = [measure(l, font, unit, opts) for l in lines]
    max_width = max(widths) if widths else 0.0
    overflowed = bool(opts.wrap_width_in and max_width > opts.wrap_width_in + 1e-9)

    if opts.font == "Helvetica":
        from . import block_text
        return LaidOutText(block_text.render(lines,widths,opts,font,unit), len(lines), max_width,
                           (len(lines)-1)*line_height+opts.size_in, overflowed)

    polylines: List[Polyline] = []
    # Baseline of the first line sits one cap height below the top, so the
    # geometry starts at y = 0 at the top of the first line's capitals.
    for idx, line in enumerate(lines):
        if opts.align == ALIGN_CENTER:
            x0 = (max_width - widths[idx]) / 2
        elif opts.align == ALIGN_RIGHT:
            x0 = max_width - widths[idx]
        else:
            x0 = 0.0
        baseline = idx * line_height
        pen = x0
        for ch in line:
            g = font.glyph(ch)
            if g is None:
                continue
            for stroke in g.strokes:
                polylines.append([
                    (pen + (px - g.left) * unit, baseline + (py - font.base_line) * unit)
                    for px, py in stroke
                ])
            pen += _glyph_advance(font, ch, unit, opts)

    height = (len(lines) - 1) * line_height + opts.size_in if lines else 0.0
    return LaidOutText(
        polylines=polylines,
        line_count=len(lines),
        width_in=max_width,
        height_in=height,
        overflowed=overflowed,
    )


def render_file(path: str, opts: Optional[TextOptions] = None) -> LaidOutText:
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        return render(fh.read(), opts)
