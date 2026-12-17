"""Editable drawing sources for a composition. File inputs are inline project assets."""
from __future__ import annotations

from base64 import b64decode
from binascii import Error as Base64Error
from copy import copy
from hashlib import sha256
from io import BytesIO
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat

from . import cad_source, generators, hershey, photo_source
from .artwork import CAD, GEN, PHOTO, SVG, TEXT, Import, parse_svg
from .project import ProjectError


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class TextOptions(StrictModel):
    font: str | None = Field(None, description="The font identifier from a Block Text drawing, or a Hershey font name.")
    weight: Literal["regular","bold"] | None = None
    hatch: Literal["parallel","spiral"] | None = None
    hatch_spacing_mm: FiniteFloat | None = Field(None, ge=.05, le=25)
    hatch_angle: FiniteFloat | None = Field(None, ge=-180, le=180)
    spiral_center_x: FiniteFloat | None = Field(None, ge=0, le=1)
    spiral_center_y: FiniteFloat | None = Field(None, ge=0, le=1)
    size_in: Annotated[FiniteFloat, Field(gt=0)] | None = None
    letter_spacing: FiniteFloat | None = None
    word_spacing: Annotated[FiniteFloat, Field(ge=0)] | None = None
    line_spacing: Annotated[FiniteFloat, Field(gt=0)] | None = None
    align: Literal["left", "center", "right"] | None = None
    wrap_width_in: Annotated[FiniteFloat, Field(gt=0)] | None = None
    wrap_to_area: bool | None = None
    tab_width: Annotated[int, Field(gt=0)] | None = None


class TextSource(StrictModel):
    type: Literal["text"]
    text: str | None = None
    options: TextOptions = Field(default_factory=TextOptions)


class SvgSource(StrictModel):
    type: Literal["svg"]
    svg: str = Field(min_length=1, description="Inline SVG markup")


class ProgramSource(StrictModel):
    type: Literal["program"]
    generator: str | None = Field(None, description="An installed Poiesis program ID")
    params: dict[str, Any] = Field(default_factory=dict)


def _photo_range(key):
    low, high = photo_source.RANGES[key]
    return Field(None, ge=low, le=high)


class PhotoOptions(StrictModel):
    polarity: Literal["dark_on_light", "light_on_dark"] | None = Field(
        None, description="Use more ink in shadows (default) or highlights (light ink on dark paper).")
    style: Literal["waves", "scribble", "spiral", "stipple"] | None = None
    frame: Literal["fit", "fill", "stretch"] | None = None
    zoom: FiniteFloat | None = _photo_range("zoom")
    offset_x: FiniteFloat | None = _photo_range("offset_x")
    offset_y: FiniteFloat | None = _photo_range("offset_y")
    spacing_mm: FiniteFloat | None = _photo_range("spacing_mm")
    waves_amplitude: FiniteFloat | None = _photo_range("waves_amplitude")
    spiral_center_x: FiniteFloat | None = _photo_range("spiral_center_x")
    spiral_center_y: FiniteFloat | None = _photo_range("spiral_center_y")
    spiral_amplitude: FiniteFloat | None = _photo_range("spiral_amplitude")
    amplitude_mm: FiniteFloat | None = _photo_range("amplitude_mm")
    wavelength_mm: FiniteFloat | None = _photo_range("wavelength_mm")
    amplitude: FiniteFloat | None = _photo_range("amplitude")
    smoothness: FiniteFloat | None = _photo_range("smoothness")
    density: FiniteFloat | None = _photo_range("density")
    contrast: FiniteFloat | None = _photo_range("contrast")


class PhotoSource(StrictModel):
    type: Literal["photo"]
    data_base64: str | None = Field(None, description="Base64-encoded HEIC/HEIF, JPEG, PNG or WebP file bytes")
    options: PhotoOptions = Field(default_factory=PhotoOptions)


def _cad_range(key):
    low, high = cad_source.RANGES[key]
    return Field(None, ge=low, le=high)


class CadOptions(StrictModel):
    projection: Literal["orthographic", "perspective"] | None = None
    style: Literal["wireframe", "outline", "shaded"] | None = Field(None, description="All model edges, visible edges, or light-driven hatching")
    azimuth: FiniteFloat | None = _cad_range("azimuth")
    elevation: FiniteFloat | None = _cad_range("elevation")
    roll: FiniteFloat | None = _cad_range("roll")
    focal_length: FiniteFloat | None = _cad_range("focal_length")
    distance: FiniteFloat | None = _cad_range("distance")
    target_x: FiniteFloat | None = _cad_range("target_x")
    target_y: FiniteFloat | None = _cad_range("target_y")
    target_z: FiniteFloat | None = _cad_range("target_z")
    light_azimuth: FiniteFloat | None = _cad_range("light_azimuth")
    light_elevation: FiniteFloat | None = _cad_range("light_elevation")
    fill_light: FiniteFloat | None = _cad_range("fill_light")
    clip_enabled: bool | None = None
    clip_axis: Literal["x", "y", "z"] | None = None
    clip_position: FiniteFloat | None = _cad_range("clip_position")
    clip_flip: bool | None = None


class CadSource(StrictModel):
    type: Literal["cad"]
    format: Literal["obj", "stl"] | None = Field(None, description="Required when supplying model bytes")
    data_base64: str | None = Field(None, description="Base64-encoded OBJ or STL mesh")
    target_faces: int | None = Field(None, ge=cad_source.MIN_TARGET_FACES, le=cad_source.MAX_TRIANGLES,
                                     description="Simplify the original mesh to at most this many triangles. Null restores the original mesh.")
    options: CadOptions = Field(default_factory=CadOptions)


def _store_asset(project, member, contents, suffix):
    # Immutable, deterministic names make the same preview and apply reference the
    # same asset. Keep owner identity in the name for ordinary native file edits.
    stem = f"{member.id}-{sha256(contents).hexdigest()}"
    filename = f"{stem}{suffix}"
    destination = photo_source.asset_path(project.path, filename)
    destination.parent.mkdir(parents=True, exist_ok=True)
    counter = 1
    # Native linked drawings can replace their file in place. Leave those
    # bytes intact for any other members still using the same filename.
    while destination.exists() and destination.read_bytes() != contents:
        filename = f"{stem}-{counter}{suffix}"
        destination = photo_source.asset_path(project.path, filename)
        counter += 1
    if not destination.exists():
        destination.write_bytes(contents)
    member.asset = filename


def _same_asset(project, member, contents):
    if not member.asset:
        return False
    path = photo_source.asset_path(project.path, member.asset)
    return path.is_file() and path.read_bytes() == contents


def _set_program(project, member, source, parent, force):
    gid = source.generator or member.generator
    if not gid:
        raise ProjectError("a new program source needs a generator ID")
    definition = generators.get(gid, project.path)
    params, reset = generators.coerce(definition.params, source.params)
    invalid = [key for key, value in source.params.items()
               if key in reset or params.get(key) != value
               or isinstance(params.get(key), bool) != isinstance(value, bool)]
    if invalid:
        raise ProjectError(f"{gid}: invalid program parameters: {', '.join(invalid)}")
    merged = {**(member.gen_params if gid == member.generator else {}), **source.params}
    if force or member.generator != gid or member.gen_params != merged:
        member.generator, member.gen_params = gid, merged
        quad = project.areas.resolve_checked(parent) if parent else None
        project._render_generated(member, quad, project.areas.get(parent).name if parent else None, project.areas.outline_uv(parent), project.areas.seams(parent))


def _set_text(project, member, source):
    raw = member.raw_text if source.text is None else source.text
    if raw is None:
        raise ProjectError("a new text source needs text")
    options = {**member.text_options, **source.options.model_dump(exclude_none=True)}
    if options.get("font") not in (None, "Helvetica") and options["font"] not in {font["name"] for font in hershey.available()}:
        raise ProjectError(f"unknown font {options['font']!r}")
    if options != member.text_options or raw != member.raw_text:
        member.raw_text, member.text_options = raw, options
        project._lay_out_text(member)


def _set_svg(project, member, source):
    data = source.svg.encode("utf-8")
    if _same_asset(project, member, data):
        return
    parsed = parse_svg(source.svg, member.name)
    _store_asset(project, member, data, ".svg")
    member.page, member.polylines = parsed.page, parsed.polylines
    # Keep native integration metadata on an adopted, linked SVG.
    member.detail.pop("viewport_ignored", None)
    member.detail.update(parsed.detail)


def _set_photo(project, art, member, source, parent):
    if source.data_base64 is not None:
        if len(source.data_base64) > 4 * ((photo_source.MAX_UPLOAD + 2) // 3):
            raise ProjectError("choose a photo smaller than 32 MiB")
        try:
            raw = b64decode(source.data_base64, validate=True)
        except (Base64Error, ValueError) as exc:
            raise ProjectError("the photo data_base64 field needs base64-encoded image bytes") from exc
        if len(raw) > photo_source.MAX_UPLOAD:
            raise ProjectError("choose a photo smaller than 32 MiB")
        if not _same_asset(project, member, raw):
            _, (width, height), suffix = photo_source.decode(BytesIO(raw))
            _store_asset(project, member, raw, suffix)
            member.detail.update(width_px=width, height_px=height)
    if not member.asset:
        raise ProjectError("a new photo source needs data_base64")
    member.photo_options = photo_source.options(member.photo_options, source.options.model_dump(exclude_none=True))
    quad = project.areas.resolve_checked(parent) if parent else None
    photo_source.refresh(art, photo_source.frame_quad(art, quad), project.path)


def _set_cad(project, member, source):
    if source.data_base64 is not None:
        if not source.format:
            raise ProjectError("CAD model bytes require an obj or stl format")
        if len(source.data_base64) > 4 * ((cad_source.MAX_UPLOAD + 2) // 3):
            raise ProjectError(cad_source.UPLOAD_SIZE_ERROR)
        try:
            raw = b64decode(source.data_base64, validate=True)
        except (Base64Error, ValueError) as exc:
            raise ProjectError("CAD data_base64 must contain base64-encoded model bytes") from exc
        if len(raw) > cad_source.MAX_UPLOAD:
            raise ProjectError(cad_source.UPLOAD_SIZE_ERROR)
        _store_asset(project, member, raw, "." + source.format)
    elif source.format:
        raise ProjectError("supply model bytes when specifying the CAD format")
    if not member.asset:
        raise ProjectError("a new CAD source needs model bytes")
    if "target_faces" in source.model_fields_set:
        member.cad_target_faces = source.target_faces
    project.render_cad(member, source.options.model_dump(exclude_none=True))


def apply_source(project, art, source, parent, name):
    if art and art.merged:
        raise ProjectError("split the combined SVG before changing its source")
    kind = {"text": TEXT, "svg": SVG, "program": GEN, "photo": PHOTO, "cad": CAD}[source.type]
    old = copy(art.members[0]) if art else None
    if art is None:
        member = Import(id=project.artworks._new_member_id(), name=name, kind=kind)
        art = project.artworks.add(member)
    elif old.kind != kind:
        member = Import(id=old.id, name=old.name, kind=kind)
        art.members = [member]
        art.set_crop(None)
    else:
        member = art.members[0]
    if isinstance(source, TextSource):
        _set_text(project, member, source)
    elif isinstance(source, SvgSource):
        _set_svg(project, member, source)
    elif isinstance(source, ProgramSource):
        _set_program(project, member, source, parent, force=art.area != parent)
    elif isinstance(source, CadSource):
        _set_cad(project, member, source)
    else:
        _set_photo(project, art, member, source, parent)
    if old and old.asset and old.asset != member.asset:
        project._drop_asset(old)
    art.invalidate()
    return art
