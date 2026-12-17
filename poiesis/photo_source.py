"""Turn an oriented raster photograph into pen strokes in physical frame inches."""
from __future__ import annotations

from functools import lru_cache
import math
from pathlib import Path
import random

from PIL import Image, ImageOps
from pillow_heif import register_heif_opener

from . import path_cache
from .areas import project_into
from .geometry import clip_to_quad, quad_mean_extent
from .scribble import render_scribble

register_heif_opener(thumbnails=False, depth_images=False, aux_images=False)
FORMATS = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp", "HEIF": ".heic"}
MAX_UPLOAD = 32 * 1024 * 1024
MAX_PIXELS = 50_000_000
# Bounds the generated circle, including samples outside the photo frame.
MAX_SPIRAL_SAMPLES = 1_400_000
DEFAULTS = {"style": "waves", "frame": "fill", "zoom": 1.0, "offset_x": 0.0,
            "offset_y": 0.0, "spacing_mm": 3.0, "amplitude": .7,
            "contrast": 1.0, "density": 1.0, "polarity": "dark_on_light"}
RANGES = {"smoothness": (0, 1), "zoom": (1, 8), "offset_x": (-1, 1), "offset_y": (-1, 1),
          "spacing_mm": (.5, 10), "amplitude": (0, 1), "contrast": (.25, 3),
          "density": (.2, 2), "wavelength_mm": (.5, 20), "amplitude_mm": (0, 5), "spiral_amplitude": (0, 2),
          "spiral_center_x": (0, 1), "spiral_center_y": (0, 1), "waves_amplitude": (0, 2)}


def options(current=None, changes=None):
    result = {**DEFAULTS, **(current or {}), **(changes or {})}
    if result.keys() - (DEFAULTS.keys() | RANGES.keys()):
        raise ValueError("Unknown photo setting")
    if result["style"] not in ("waves", "stipple", "spiral", "scribble"):
        raise ValueError("Unknown photo plot style")
    if result["polarity"] not in ("dark_on_light", "light_on_dark"):
        raise ValueError("Choose dark on light or light on dark")
    if result["frame"] not in ("fit", "fill", "stretch"):
        raise ValueError("Choose Fit, Fill or Stretch")
    for key, (low, high) in RANGES.items():
        if key not in result:
            continue
        if key == "spacing_mm" and result["style"] != "spiral":
            low = .8
        v = result[key]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not low <= v <= high:
            raise ValueError(f"{key} must be between {low} and {high}")
    if result["style"] == "spiral":
        # Interpret a saved physical amplitude at its original turn spacing.
        # After conversion, editing spacing retains the normalized value.
        legacy = current if current and current.get("style") == "spiral" else result
        mm = result.pop("amplitude_mm", None)
        if mm is not None and "amplitude_mm" in (changes or {}) and "spiral_amplitude" not in changes:
            result["spiral_amplitude"] = 2 * mm / result["spacing_mm"]
        elif "spiral_amplitude" not in result:
            result["spiral_amplitude"] = (2 * mm / legacy.get("spacing_mm",3) if mm is not None
                                          else .9 * legacy.get("amplitude",.7))
        if result["spiral_amplitude"] > 2:
            raise ValueError("Spiral peak displacement cannot exceed one turn spacing.")
        result.setdefault("wavelength_mm", 1 / result["density"])
    return result


def decode(source, *, background="white"):
    """Retain original file bytes separately; use a bounded, oriented working raster."""
    try:
        with Image.open(source, formats=list(FORMATS)) as original:
            if original.width * original.height > MAX_PIXELS:
                raise Image.DecompressionBombError
            # The HEIF opener selects the primary still, even when it isn't frame zero.
            # Pillow identifies some iPhone JPEGs with an extra gain map as MPO.
            fmt = "JPEG" if original.format == "MPO" else original.format
            ImageOps.exif_transpose(original, in_place=True)
            size = original.size
            original.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            rgba = original.convert("RGBA")
            rgb = Image.new("RGB", original.size, background)
            rgb.paste(rgba, mask=rgba.getchannel("A"))
            return rgb, size, FORMATS[fmt]
    except Image.DecompressionBombError as exc:
        raise ValueError("Choose a photograph under 50 megapixels") from exc
    except (OSError, EOFError, RuntimeError, SyntaxError, ValueError) as exc:
        raise ValueError("Choose a readable HEIC/HEIF, JPEG, PNG or WebP photo") from exc


def asset_path(project_path, name):
    directory = (Path(project_path) / "assets").resolve()
    if not name or Path(name).name != name:
        raise ValueError("Invalid photo asset name")
    path = (directory / name).resolve()
    if path.parent != directory:
        raise ValueError("Invalid photo asset location")
    return path


@lru_cache(maxsize=6)
def _luminance(path, stamp, polarity):
    rgb, _, _ = decode(path, background=paper_color(polarity))
    return rgb.convert("L")


class FramedImage:
    """Sample image luminance at a pen position in the destination rectangle."""

    def __init__(self, source, width, height, opts):
        iw, ih = source.size
        if opts["frame"] == "stretch":
            w, h = width, height
        else:
            choose = max if opts["frame"] == "fill" else min
            scale = choose(width / iw, height / ih)
            w, h = iw * scale, ih * scale
        self.w, self.h = w * opts["zoom"], h * opts["zoom"]
        self.x = (width - self.w) / 2 + opts["offset_x"] * width
        self.y = (height - self.h) / 2 + opts["offset_y"] * height
        self.left, self.top = max(0, self.x), max(0, self.y)
        self.right, self.bottom = min(width, self.x + self.w), min(height, self.y + self.h)
        self.iw, self.ih = iw, ih
        self.source = source
        self.pixels = source.load()
        power = opts["contrast"]
        self.tones = []
        for gray in range(256):
            dark = (255 - gray) ** power
            self.tones.append(dark / (dark + gray ** power))

    def darkness(self, x, y):
        px = min(self.iw - 1, max(0, int((x - self.x) / self.w * self.iw)))
        py = min(self.ih - 1, max(0, int((y - self.y) / self.h * self.ih)))
        return self.tones[self.pixels[px, py]]


def _oscillation(tone, density):
    """Cycles per line spacing. Bright paper stays flat, shadows oscillate tightly."""
    return density * (0.08 + 3.5 * tone ** 1.45)


def _clip_frame(lines, image):
    frame = [(image.left,image.top), (image.right,image.top),
             (image.right,image.bottom), (image.left,image.bottom)]
    paths = clip_to_quad(lines, frame)
    for path in paths:
        for i in (0, -1):
            x, y = path[i]
            path[i] = (min(image.right,max(image.left,x)), min(image.bottom,max(image.top,y)))
    return paths


def _waves(image, pitch, opts):
    width, height = image.right - image.left, image.bottom - image.top
    rows = max(1, math.ceil(height / pitch))
    row_height = height / rows
    peak = row_height * .5 * opts.get("waves_amplitude", .98 * opts["amplitude"])
    lines = []
    for row in range(rows):
        mid = image.top + (row + 0.5) * row_height
        phase = row * 2.399963  # stagger the crests between adjacent rows
        travel = 0.0
        line = []
        while True:
            x = image.right - travel if row % 2 else image.left + travel
            tone = image.darkness(x, mid)
            frequency = _oscillation(tone, opts["density"])
            if tone >= 0.005:
                amplitude = peak * tone ** 0.75
                line.append((x, mid + amplitude * math.sin(phase)))
            elif line:
                if len(line) > 1:
                    lines.append(line)
                line = []
            if travel >= width:
                break
            # Resolve peaks in dark passages and continue sampling bright areas
            # often enough to pick up the next edge of the subject.
            step = min(width - travel, pitch / max(6, 8 * frequency))
            phase += math.tau * frequency * step / pitch
            travel = min(width, travel + step)
        if len(line) > 1:
            lines.append(line)
    if peak > row_height / 2:
        return _clip_frame(lines, image)
    return lines


def _stipple(image, pitch, opts):
    rng = random.Random(2031)
    width, height = image.right - image.left, image.bottom - image.top
    # A sampling cell can hold nine marks in a dense shadow. Stratifying the
    # candidates prevents dot clusters from leaving accidental empty patches.
    spacing = max(pitch / (3 * math.sqrt(opts["density"])), math.sqrt(width * height / 24_000))
    cols = max(1, math.ceil(width / spacing))
    rows = max(1, math.ceil(height / spacing))
    dx, dy = width / cols, height / rows
    max_radius = min(0.22 / 25.4, dx * 0.18, dy * 0.18)
    marks = []
    for row in range(rows):
        for i in range(cols):
            col = cols - 1 - i if row % 2 else i
            x = image.left + (col + rng.uniform(0.2, 0.8)) * dx
            y = image.top + (row + rng.uniform(0.2, 0.8)) * dy
            tone = image.darkness(x, y)
            if rng.random() < tone ** 1.65:
                # A tiny filled pen dab survives duplicate-point optimization
                # and is visible at print size even with a fine nib.
                r = max_radius * (0.2 + 0.8 * tone)
                marks.append([(x, y), (x + r, y), (x, y + r), (x - r, y),
                              (x, y - r), (x + r, y), (x, y)])
    return marks


def _spiral(image, pitch, opts):
    width, height = image.right - image.left, image.bottom - image.top
    cx = image.left + width * opts.get("spiral_center_x", .5)
    cy = image.top + height * opts.get("spiral_center_y", .5)
    radius = math.hypot(max(cx-image.left,image.right-cx), max(cy-image.top,image.bottom-cy))
    growth = pitch / math.tau
    peak = pitch * opts["spiral_amplitude"] / 2
    wavelength = opts["wavelength_mm"] / 25.4
    end_angle = (radius + peak) / growth
    if end_angle > MAX_SPIRAL_SAMPLES * .08:
        raise ValueError("Too many spiral turns. Increase line spacing or reduce the frame size.")
    step = wavelength / 12 if peak else max(.025, radius / 90)
    theta = 0.0
    line = []
    for _ in range(MAX_SPIRAL_SAMPLES):
        r = theta * growth
        co, si = math.cos(theta), math.sin(theta)
        x, y = cx + r * co, cy + r * si
        # Exact distance along the unmodulated centerline determines phase.
        # Tone changes only the excursion. White remains a smooth pen stroke.
        arc = .5 * growth * (theta * math.hypot(1, theta) + math.asinh(theta))
        amplitude = min(peak, r) * image.darkness(x, y)
        modulated = r + amplitude * math.sin(math.tau * arc / wavelength)
        line.append((cx + modulated * co, cy + modulated * si))
        if theta == end_angle:
            # Clip in traversal order and interpolate the exact entry/exit
            # points. A pen lift never skips ahead to a different revolution.
            return _clip_frame([line], image)
        theta = min(end_angle, theta + min(.08, step / math.hypot(r,growth)))
    raise ValueError(f"Spiral exceeds {MAX_SPIRAL_SAMPLES:,} samples before clipping. Increase line spacing or wavelength, or reduce the frame size.")


RENDERERS = {"waves": _waves, "stipple": _stipple, "spiral": _spiral, "scribble": render_scribble}


def paper_color(polarity):
    return "black" if polarity == "light_on_dark" else "white"


def render(source, width, height, opts):
    # All styles, including scribble's gradient guide, work in dark-ink space.
    if opts.get("polarity") == "light_on_dark":
        source = ImageOps.invert(source)
    image = FramedImage(source, width, height, opts)
    w, h = image.right - image.left, image.bottom - image.top
    if w <= 0 or h <= 0:
        return []
    pitch = opts["spacing_mm"] / 25.4
    if opts["style"] != "spiral":
        # These renderers bound work through their sampling-cell size.
        pitch = max(pitch, math.sqrt(w * h / 6000), w / 800, h / 800)
    if opts["style"] == "waves":
        samples_per_pitch = 8 * _oscillation(1, opts["density"])
        pitch = max(pitch, math.sqrt(w * h * samples_per_pitch / 230_000))
    return RENDERERS[opts["style"]](image, pitch, opts)


def frame_quad(art, quad):
    if quad is not None and art.canvas_frame is not None:
        return project_into(quad, art.canvas_frame)
    return quad


def cache_options(opts):
    """Distinguish physical-pitch spirals from paths saved with the old pitch floor."""
    if opts.get("style") == "spiral":
        return {**opts, "spiral_renderer": 4}
    return opts


def refresh(art, quad, project_path):
    member = art.members[0]
    opts = options(member.photo_options)
    if quad is not None:
        width, height = quad_mean_extent(quad)
    else:
        iw, ih = member.detail["width_px"], member.detail["height_px"]
        width, height = 6 * iw / max(iw, ih), 6 * ih / max(iw, ih)
    path = asset_path(project_path, member.asset)
    try:
        stamp = path_cache.asset_key(path)
    except FileNotFoundError as exc:
        raise ValueError("Photo source file is missing") from exc
    key = ["photo", stamp, width, height, cache_options(opts)]
    if art._cache.get("photo_render") == key:
        return
    def draw():
        pixels = _luminance(path, stamp, opts["polarity"])
        return render(pixels, width, height, opts), None

    member.polylines, _ = path_cache.rendered(project_path, key, draw)
    member.page = (width, height)
    member.detail.pop("error", None)
    art.invalidate()
    art._cache["photo_render"] = key
