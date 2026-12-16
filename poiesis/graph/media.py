"""Graph adapters for Studio's raster and pen-space renderers.

An image on a wire describes an immutable project asset, its physical frame,
and an ordered rendering recipe. Pixel buffers stay in the raster cache.
"""
import json
import random

from PIL import Image

from .. import effects, image_effects, photo_source
from ..geometry import bbox, quad_mean_extent
from ..placement import fit
from .components import MAX_POINTS, mapped, one, strokes
from .model import Data, EFFECT_TITLES


def is_image(project, key):
    if key in project.areas:
        return bool((project.areas.get(key).background or {}).get("asset"))
    return key in project.artworks and project.artworks.get(key).kind == "photo"


def capture_images(project, refs):
    def capture(key):
        path, settings = image_effects.image_source(project, key)
        if not path.is_file():
            raise ValueError("The captured photo file is missing")
        return dict(element=key, asset=path.name, settings=settings,
                    quad=image_effects.image_quad(project, key))

    if not refs.items():
        raise ValueError("Pick an image on the canvas")
    return mapped(refs, "image", capture)


def source(project, image):
    return photo_source.asset_path(project.path, image["asset"]), image["settings"]


def as_raster(project, image, background="white"):
    try:
        return image_effects.render(*source(project, image), background)
    except OSError as exc:
        raise ValueError("Cannot read the captured image") from exc


def with_effect(image, effect):
    settings = json.loads(image["settings"])
    settings.setdefault("graph_effects", []).append(effect)
    return {**image, "settings": json.dumps(settings, sort_keys=True)}


def convert_photos(project, images, style, options):
    opts = photo_source.options({**options, "frame": "stretch", "style": style})
    branches = []
    points = 0
    frames = []
    for path, items in images.branches:
        lines = []
        for image in items:
            quad = image["quad"]
            width, height = quad_mean_extent(quad)
            background = photo_source.paper_color(opts["polarity"])
            raster = as_raster(project, image, background)
            # Transparent gaps (including refracted edge rays) are blank paper.
            paper = Image.new("RGB", raster.size, background)
            paper.paste(raster, mask=raster.getchannel("A"))
            local = photo_source.render(paper.convert("L"), width, height, opts)
            points += sum(map(len, local))
            if points > MAX_POINTS:
                advice = "Increase turn spacing or wavelength." if style == "spiral" else "Increase line spacing or reduce density."
                raise ValueError(f"Photo drawing needs {points:,} points. The graph limit is {MAX_POINTS:,}. {advice}")
            placed = fit(local, quad, mode="stretch", source_box=(0, 0, width, height))
            lines.extend(strokes(placed.polylines))
            frames.append(quad)
        branches.append((path, tuple(lines)))
    frame = frames[0] if frames and all(q == frames[0] for q in frames) else None
    return Data("ink", tuple(branches), frame)


def apply_to_ink(data, effect):
    quad = data.frame
    if quad is None:
        bounds = bbox(data.items())
        if bounds is None:
            return data
        x, y, right, bottom = bounds
        # A single horizontal/vertical path still needs a usable optical frame.
        if right - x < 1e-7:
            x, right = x - .5, right + .5
        if bottom - y < 1e-7:
            y, bottom = y - .5, bottom + .5
        quad = ((x, y), (right, y), (right, bottom), (x, bottom))
    branches = []
    points = 0
    for path, lines in data.branches:
        result = strokes(effects.apply_stack(lines, quad, [effect]))
        points += sum(map(len, result))
        if points > MAX_POINTS:
            raise ValueError("Effect exceeds the graph point limit. Reduce its settings or the incoming stroke count.")
        branches.append((path, result))
    return Data("ink", tuple(branches), quad)


def compute(project, kind, cfg, inputs, data):
    if kind == "element_image":
        return data
    if kind == "photo_sample":
        images = data.items()
        if len(images) != 1:
            raise ValueError("Capture one image for the Photo input")
        value = image_effects.brightness(source(project, images[0]),
                                         one(inputs, "x", .5), one(inputs, "y", .5))
        return Data.single("number", [value])
    params = dict(cfg)
    for key, default in cfg.items():
        if key in inputs:
            value = one(inputs, key, default)
            # Integral slider values can arrive as JSON floating point numbers.
            params[key] = int(value) if type(default) is int and int(value) == value else value
    if kind.startswith("photo_"):
        return convert_photos(project, data, kind.removeprefix("photo_"), params)
    effect_kind = kind.removeprefix("fx_")
    if effect_kind not in EFFECT_TITLES:
        raise ValueError("Unknown media effect")
    if effect_kind == "grid":
        seed = params.pop("seed")
        if type(seed) is not int or not 0 <= seed <= 65535:
            raise ValueError("Shuffle seed must be a whole number from 0 to 65535")
        if params.get("order") == []:
            del params["order"]
        else:
            seed = 0
    effect, = effects.validate_stack([{"id": "graph", "type": effect_kind, **params}])
    if effect_kind == "grid" and seed:
        random.Random(seed).shuffle(effect["order"])
    if data.kind == "image":
        return mapped(data, "image", lambda image: with_effect(image, effect))
    return apply_to_ink(data, effect)


def resolve(project, kind, cfg, inputs, read_ink):
    port = "elements" if kind == "element_image" else "source" if kind.startswith("fx_") else "photo"
    data = inputs[port]
    if data.kind != "element":
        return None, lambda: compute(project, kind, cfg, inputs, data)
    ids = data.items()
    if kind.startswith("fx_") and ids and any(not is_image(project, key) for key in ids):
        if any(is_image(project, key) for key in ids):
            raise ValueError("Use separate captures for images and drawings, or connect Element strokes")
        stamps, read = read_ink(data)
        return stamps, lambda: compute(project, kind, cfg, inputs, read())
    images = capture_images(project, data)
    return images.branches, lambda: compute(project, kind, cfg, inputs, images)
