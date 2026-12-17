import pytest
from PIL import Image

from poiesis import photo_source
from poiesis.composition_sources import PhotoOptions


def test_half_mm_spiral_spacing():
    config = PhotoOptions(style="spiral", spacing_mm=.5, spiral_center_x=0, spiral_center_y=1)
    opts = photo_source.options(config.model_dump(exclude_none=True))
    assert photo_source.render(Image.new("L", (30, 30)), 2, 2, opts)
    with pytest.raises(ValueError):
        photo_source.options(opts, {"spacing_mm": .49})
    for style in ("waves", "scribble", "stipple"):
        with pytest.raises(ValueError):
            photo_source.options(opts, {"style": style})
