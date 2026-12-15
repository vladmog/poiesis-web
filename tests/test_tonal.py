"""Raster proofs at physical nib width, and geometric checks on the pen paths."""
import math

import pytest
from PIL import Image, ImageDraw, ImageStat

from poiesis.tonal import METHODS, screen


def coverage(lines, size_mm=32, pen_mm=.35):
    scale = 24  # pixels per millimetre
    raster = Image.new("L", (round(size_mm * scale),) * 2, 255)
    brush = ImageDraw.Draw(raster)
    for line in lines:
        points = [(round(x * scale), round(y * scale)) for x, y in line]
        brush.line(points, fill=0, width=round(pen_mm * scale), joint="curve")
    return 1 - ImageStat.Stat(raster).mean[0] / 255


@pytest.mark.parametrize("method", METHODS)
def test_tone_response_at_pen_width(method):
    values = []
    for i in range(9):
        swatch = Image.new("L", (64, 64), round(255 * (1 - i / 8)))
        paths = screen(swatch, 32, 32, method=method)
        values.append(coverage(paths))
    assert values[0] == 0
    assert all(b - a > .055 for a, b in zip(values, values[1:]))
    assert values == pytest.approx([.94 * i / 8 for i in range(9)], abs=.065)


@pytest.mark.parametrize("method", METHODS)
def test_slits_are_respected_at_arbitrary_angles(method):
    width, height = 14.6, 10.4
    image = Image.new("L", (291, 102), 40)
    mask = Image.new("L", image.size, 255)
    ImageDraw.Draw(mask).line((99, 0, 99, 101), fill=0)
    lines = screen(image, width, height, method=method, angle_deg=31, mask=mask)
    left, right = width * 99 / 291, width * 100 / 291
    assert any(x < left for line in lines for x, y in line)
    assert any(x > right for line in lines for x, y in line)
    for line in lines:
        assert len(line) >= 2
        assert all(0 <= x <= width and 0 <= y <= height for x, y in line)
        assert max(x for x, y in line) <= left + 1e-8 or min(x for x, y in line) >= right - 1e-8


def test_grain_seed_and_mask():
    image = Image.new("L", (16, 16), 100)
    a = screen(image, 7, 7, method="grain", seed=2)
    assert a == screen(image, 7, 7, method="grain", seed=2)
    assert a != screen(image, 7, 7, method="grain", seed=3)
    assert screen(image, 7, 7, method="grain", mask=Image.new("L", image.size)) == []


def test_invalid_input():
    image = Image.new("L", (10, 10), 80)
    with pytest.raises(ValueError, match="mask"):
        screen(image, 5, 5, method="ripple", mask=Image.new("L", (1, 1)))
    for value in (0, math.inf, math.nan):
        with pytest.raises(ValueError):
            screen(image, 5, 5, method="hatch", pitch_mm=value)


def test_outlines_stop_at_frame_and_keep_holes():
    from poiesis.tonal import mask_outlines
    mask = Image.new("L", (100, 60), 0)
    brush = ImageDraw.Draw(mask)
    brush.rectangle((30, 0, 99, 59), fill=255)
    brush.rectangle((50, 20, 65, 40), fill=0)
    lines = mask_outlines(mask, 50, 30)
    assert len(lines) == 2
    edge, hole = lines
    assert sorted(edge) == [(15, 0), (15, 30)]
    assert hole[0] == hole[-1]
    assert min(x for x, y in hole) == 25
    assert max(y for x, y in hole) == 20.5
    assert mask_outlines(Image.new("L", (9, 4), 255), 15, 6) == []


def test_outlines_separate_corner_touching_islands_and_keep_small_rings():
    from poiesis.tonal import mask_outlines
    mask = Image.new("L", (6, 6))
    mask.putpixel((2, 2), 1)
    mask.putpixel((3, 3), 1)
    paths = mask_outlines(mask, 3, 3, tolerance_mm=2)
    assert len(paths) == 2
    for loop in paths:
        assert loop[0] == loop[-1]
        assert len(set(loop)) == 4
