"""Artwork: the named things you place in drawing areas.

An artwork is one or more imported files treated as a unit. Import an SVG and
you get an artwork wrapping it; merge several and you get one artwork whose
geometry is all of theirs at once, in the coordinates their own files gave them.
That last part is the whole point of merging - `svg_source.parse` hands back
absolute page inches and never shifts anything to the origin, so two layers
exported from one artboard line up by doing nothing at all.

There are two places a crop can sit, and they mean different things. A member's
crop says which part of *that file* to use; the artwork's crop frames the
assembled result. Keeping them apart is what makes splitting a merge lossless.

Geometry is in source inches, y down - the same representation text produces, so
both go through one pipeline.
"""
from __future__ import annotations

import io
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from . import crop as crop_mod, svg_source
from .crop import Crop
from .effects import validate_stack
from .geometry import BBox, Polyline, Quad, bbox, bbox_size
from .areas import validate_quad

SVG, TEXT, GEN, PHOTO, CAD = "svg", "text", "gen", "photo", "cad"
KINDS = (SVG, TEXT, GEN, PHOTO, CAD)

# How a generator's coordinates relate to the area it is drawn into: either
# they are the area's own inches, or they are a unit square to be placed.
AREA_LOCAL, FITTED = "area-local", "fitted"
SPACES = (AREA_LOCAL, FITTED)

# Page sizes closer than this are the same artboard as far as merging cares.
PAGE_TOL_IN = 0.01

DEFAULT_PLACEMENT = {
    "fit_mode": "contain",
    "align": "cc",
    "margin": 0.0,
    "rotate_deg": 0.0,
}


class ArtworkError(ValueError):
    """An artwork could not be built or changed as asked."""


# --- one imported file ------------------------------------------------------


@dataclass
class Import:
    """A single file inside an artwork.

    `polylines` is loaded from the asset (or laid out from the text) at runtime
    and is never written to the project file - the SVG in `assets/` is the
    record, and re-parsing it is cheap next to being unable to re-crop it.
    """

    id: str
    name: str
    kind: str = SVG
    asset: Optional[str] = None            # filename under the project's assets/
    raw_text: Optional[str] = None
    text_options: Dict = field(default_factory=dict)
    generator: Optional[str] = None        # a generator's id, for kind GEN
    gen_params: Dict = field(default_factory=dict)
    photo_options: Dict = field(default_factory=dict)
    cad_options: Dict = field(default_factory=dict)
    cad_target_faces: Optional[int] = None
    crop: Optional[Crop] = None            # in this file's own source inches
    page: Tuple[float, float] = (0.0, 0.0)
    detail: Dict = field(default_factory=dict)
    polylines: List[Polyline] = field(default_factory=list, repr=False)

    @property
    def geometry(self) -> List[Polyline]:
        """This file's contribution, with its own crop already applied."""
        if self.crop is None:
            return self.polylines
        return crop_mod.clip(self.polylines, self.crop)

    def to_dict(self) -> Dict:
        return {
            "id": self.id,
            "name": self.name,
            "kind": self.kind,
            "asset": self.asset,
            "raw_text": self.raw_text,
            "text_options": self.text_options,
            "generator": self.generator,
            "gen_params": self.gen_params,
            **({"photo_options": self.photo_options} if self.kind == PHOTO else {}),
            **({"cad_options": self.cad_options} if self.kind == CAD else {}),
            **({"cad_target_faces": self.cad_target_faces} if self.kind == CAD and self.cad_target_faces is not None else {}),
            "crop": self.crop.to_dict() if self.crop else None,
            "page": list(self.page),
            "detail": self.detail,
        }

    @classmethod
    def from_dict(cls, d: Dict) -> "Import":
        page = d.get("page") or (0.0, 0.0)
        return cls(
            id=str(d["id"]),
            name=str(d.get("name") or "untitled"),
            kind=d.get("kind") if d.get("kind") in KINDS else SVG,
            asset=d.get("asset"),
            raw_text=d.get("raw_text"),
            text_options=dict(d.get("text_options") or {}),
            generator=d.get("generator") or None,
            gen_params=dict(d.get("gen_params") or {}),
            photo_options=dict(d.get("photo_options") or {}),
            cad_options=dict(d.get("cad_options") or {}),
            cad_target_faces=d.get("cad_target_faces"),
            crop=Crop.from_dict(d["crop"]) if d.get("crop") else None,
            page=(float(page[0]), float(page[1])),
            detail=dict(d.get("detail") or {}),
        )

    def info(self) -> Dict:
        d = self.to_dict()
        d.pop("raw_text", None)
        d["text"] = self.raw_text if self.kind == TEXT else None
        d["space"] = self.detail.get("space") if self.kind == GEN else None
        if self.kind == PHOTO:
            d["space"] = AREA_LOCAL
        d["path_count"] = len(self.polylines)
        d["cropped"] = self.crop is not None
        return d


def parse_svg(data: str, name: str) -> Import:
    """Turn SVG text into an import, or say why it cannot be plotted."""
    try:
        drawing = svg_source.parse(io.StringIO(data))
    except Exception as exc:                                # noqa: BLE001
        raise ArtworkError(f"could not parse that SVG: {exc}")
    if not drawing.polylines:
        raise ArtworkError("that SVG has no strokes to plot")
    detail = {"paths": drawing.path_count, "skipped": drawing.skipped}
    if drawing.viewport_ignored:
        detail["viewport_ignored"] = True
    imp = Import(id="", name=name, kind=SVG, page=drawing.page_in, detail=detail)
    imp.polylines = drawing.polylines
    return imp


# --- a placed unit ----------------------------------------------------------


@dataclass
class Artwork:
    """One or more imports, named, cropped and placed in a drawing area."""

    id: str
    name: str
    members: List[Import] = field(default_factory=list)
    crop: Optional[Crop] = None            # over the assembled geometry
    area: Optional[str] = None
    fit_mode: str = "contain"
    align: str = "cc"
    margin: float = 0.0
    rotate_deg: float = 0.0
    canvas_frame: Optional[Quad] = None  # final placement, in the area's fractions
    enabled: bool = True
    order: int = 0
    effects: List[Dict] = field(default_factory=list)
    net_guide: Optional[str] = None
    root_placed: bool = False
    reference: Optional[Dict] = None  # Original fitting space for a drawing placed without its owner.

    # Clipping a big drawing is real work, and every readout wants the result.
    # The cache is dropped whenever anything it depends on is touched.
    _cache: Dict = field(default_factory=dict, repr=False, compare=False)

    def invalidate(self) -> None:
        self._cache.clear()

    # --- what it is ---

    @property
    def kind(self) -> str:
        return self.members[0].kind if self.members else SVG

    @property
    def merged(self) -> bool:
        return len(self.members) > 1

    @property
    def space(self) -> Optional[str]:
        """For a generated artwork, which coordinates it was drawn in.

        Read from `detail` rather than stored, because the generator file
        declares it and the user may edit that file at any moment.
        """
        if self.kind == PHOTO:
            return AREA_LOCAL
        if self.kind != GEN or not self.members:
            return None
        return self.members[0].detail.get("space") or FITTED

    @property
    def croppable(self) -> bool:
        """Text is laid out to fit already, and an area-local generator has
        already been drawn to its area's edges; only free-standing artwork gets
        cropped."""
        return self.kind == SVG or self.space == FITTED

    # --- geometry ---

    @property
    def assembled(self) -> List[Polyline]:
        """Every member's geometry, in the coordinates its own file gave it."""
        if "assembled" not in self._cache:
            out: List[Polyline] = []
            for m in self.members:
                out.extend(m.geometry)
            self._cache["assembled"] = out
        return self._cache["assembled"]

    @property
    def clipped(self) -> List[Polyline]:
        """The assembly with the artwork's own crop applied."""
        if "clipped" not in self._cache:
            art = self.assembled
            self._cache["clipped"] = (
                crop_mod.clip(art, self.crop) if self.crop else art)
        return self._cache["clipped"]

    @property
    def box(self) -> Optional[BBox]:
        """The assembly's bounding box. Its origin matters - nothing is re-zeroed."""
        return bbox(self.assembled)

    @property
    def full_size(self) -> Tuple[float, float]:
        b = self.box
        return bbox_size(b) if b else (0.0, 0.0)

    @property
    def ink_size(self) -> Tuple[float, float]:
        b = bbox(self.clipped)
        return bbox_size(b) if b else (0.0, 0.0)

    @property
    def frame_size(self) -> Tuple[float, float]:
        """What to mark on the paper: the frame drawn, not the ink that survives it."""
        if self.kind == CAD and self.crop is None:
            return self.members[0].page
        return self.crop.extent if self.crop else self.full_size

    def set_crop(self, crop: Optional[Crop]) -> None:
        if crop is not None and not self.croppable:
            raise ArtworkError(
                "only drawn artwork can be cropped - text is laid out to fit already")
        self.crop = crop
        self.invalidate()

    def page_mismatch(self) -> Optional[Dict]:
        """Members whose pages disagree, if any.

        Merging trusts each file's own coordinates. When the files were drawn on
        the same page that is exactly right; when they were not, the alignment
        is a guess, and the user should hear so rather than wonder why one piece
        is off in a corner.
        """
        pages = [m.page for m in self.members if m.page and m.page[0] > 0]
        if len(pages) < 2:
            return None
        first = pages[0]
        odd = [m.name for m in self.members
               if m.page and m.page[0] > 0
               and (abs(m.page[0] - first[0]) > PAGE_TOL_IN
                    or abs(m.page[1] - first[1]) > PAGE_TOL_IN)]
        if not odd:
            return None
        return {"pages": [list(p) for p in pages], "differing": odd}

    # --- placement ---

    def fitting_space(self, quad, outline=(), seams=()):
        # Size matrix circles and physical hatch gaps in the final frame.
        # Stretching a paper-sized board would distort both on a free resize.
        if (self.canvas_frame and quad is not None and self.kind == GEN
                and self.members[0].generator == "fretboard_matrix"):
            from .areas import project_into
            return project_into(quad, self.canvas_frame), (), ()
        if self.canvas_frame and self.reference:
            return self.reference["quad"], self.reference["outline"], self.reference["seams"]
        return quad, outline, seams

    def placement(self) -> Dict:
        return {"fit_mode": self.fit_mode, "align": self.align,
                "margin": self.margin, "rotate_deg": self.rotate_deg,
                "canvas_frame": ([list(p) for p in self.canvas_frame]
                                 if self.canvas_frame is not None else None)}

    def set_placement(self, data: Dict) -> None:
        if "canvas_frame" in data:
            frame = data["canvas_frame"]
            if frame is not None:
                try:
                    frame = tuple(tuple(float(c) for c in point) for point in frame)
                    if any(len(point) != 2 for point in frame):
                        raise ValueError("every corner needs two coordinates")
                    why = validate_quad(frame, min_extent=1e-8)
                    if why:
                        raise ValueError(why)
                except (TypeError, ValueError) as exc:
                    raise ArtworkError(f"invalid canvas size: {exc}") from exc
            self.canvas_frame = frame
            if frame is None:
                self.reference = None
        if "fit_mode" in data and data["fit_mode"]:
            self.fit_mode = str(data["fit_mode"])
        if "align" in data and data["align"]:
            self.align = str(data["align"])
        if data.get("margin") is not None:
            self.margin = max(0.0, float(data["margin"]))
        if data.get("rotate_deg") is not None:
            self.rotate_deg = float(data["rotate_deg"]) % 360.0

    # --- serialisation ---

    def to_dict(self) -> Dict:
        return {
            "id": self.id,
            "name": self.name,
            "members": [m.to_dict() for m in self.members],
            "crop": self.crop.to_dict() if self.crop else None,
            "area": self.area,
            "enabled": self.enabled,
            "order": self.order,
            "effects": self.effects,
            **({"net_guide": self.net_guide} if self.net_guide else {}),
            **({"root_placed": True} if self.root_placed else {}),
            **({"reference": self.reference} if self.reference else {}),
            **self.placement(),
        }

    @classmethod
    def from_dict(cls, d: Dict) -> "Artwork":
        art = cls(
            id=str(d["id"]),
            name=str(d.get("name") or "Artwork"),
            members=[Import.from_dict(m) for m in (d.get("members") or ())],
            crop=Crop.from_dict(d["crop"]) if d.get("crop") else None,
            area=d.get("area") or None,
            enabled=bool(d.get("enabled", True)),
            order=int(d.get("order", 0)),
            effects=validate_stack(d.get("effects", [])),
            root_placed=bool(d.get("root_placed")), net_guide=d.get("net_guide"), reference=d.get("reference"),
        )
        art.set_placement(d)
        return art

    def info(self) -> Dict:
        d = self.to_dict()
        d["members"] = [m.info() for m in self.members]
        d["kind"] = self.kind
        d["space"] = self.space
        d["generator"] = self.members[0].generator if self.members else None
        d["gen_error"] = (self.members[0].detail.get("error")
                          if self.kind == GEN and self.members else None)
        d["merged"] = self.merged
        d["croppable"] = self.croppable
        d["cropped"] = self.crop is not None
        d["path_count"] = len(self.clipped)
        d["width_in"], d["height_in"] = self.frame_size
        d["ink_size_in"] = list(self.ink_size)
        d["full_size_in"] = list(self.full_size)
        d["page_mismatch"] = self.page_mismatch()
        d["custom_size"] = self.canvas_frame is not None
        return d


# --- the set of them --------------------------------------------------------


class ArtworkSet:
    """Every artwork in a project, in the order they are drawn."""

    def __init__(self, items: Optional[Iterable[Artwork]] = None) -> None:
        self.items: Dict[str, Artwork] = {a.id: a for a in (items or ())}

    def __contains__(self, aid: object) -> bool:
        return aid in self.items

    def __len__(self) -> int:
        return len(self.items)

    def get(self, aid: str) -> Artwork:
        a = self.items.get(aid)
        if a is None:
            raise ArtworkError(f"no artwork {aid!r}")
        return a

    def ordered(self) -> List[Artwork]:
        return sorted(self.items.values(), key=lambda a: (a.order, a.name.lower(), a.id))

    def in_area(self, area_id: str) -> List[Artwork]:
        return [a for a in self.ordered() if a.area == area_id and a.enabled]

    def unassigned(self) -> List[Artwork]:
        return [a for a in self.ordered() if a.area is None]

    # --- ids and names ---

    def _new_id(self, prefix: str = "art") -> str:
        n = 1
        while f"{prefix}{n}" in self.items:
            n += 1
        return f"{prefix}{n}"

    def _new_member_id(self) -> str:
        taken = {m.id for a in self.items.values() for m in a.members}
        n = 1
        while f"file{n}" in taken:
            n += 1
        return f"file{n}"

    def _unique_name(self, name: str, ignore: Optional[str] = None) -> str:
        taken = {a.name for a in self.items.values() if a.id != ignore}
        if name not in taken:
            return name
        n = 2
        while f"{name} {n}" in taken:
            n += 1
        return f"{name} {n}"

    def rename(self, aid: str, name: str) -> Artwork:
        art = self.get(aid)
        art.name = self._unique_name(name.strip() or art.name, ignore=aid)
        return art

    # --- adding ---

    def add(self, imp: Import, name: Optional[str] = None,
            defaults: Optional[Dict] = None) -> Artwork:
        """Wrap one import as a new artwork."""
        imp.id = imp.id or self._new_member_id()
        art = Artwork(id=self._new_id(), name=self._unique_name(name or imp.name),
                      members=[imp], order=len(self.items))
        art.set_placement(defaults or DEFAULT_PLACEMENT)
        self.items[art.id] = art
        return art

    def remove(self, aid: str) -> Artwork:
        art = self.get(aid)
        del self.items[aid]
        return art

    def reorder(self, ids: Sequence[str]) -> List[Artwork]:
        for i, aid in enumerate(ids):
            if aid in self.items:
                self.items[aid].order = i
        return self.ordered()

    def assign(self, aid: str, area: Optional[str]) -> Artwork:
        art = self.get(aid)
        art.area = area
        if area:
            art.root_placed = False
        return art

    def orphan_from(self, area_id: str) -> List[Artwork]:
        """Unassign anything that pointed at a drawing area that is gone.

        Deleting an area must not delete the work placed in it - the artwork is
        still imported, still cropped, and still wants somewhere to go.
        """
        orphaned = [a for a in self.items.values() if a.area == area_id]
        for a in orphaned:
            a.area = None
        return orphaned

    # --- merging ---

    def merge(self, ids: Sequence[str], name: Optional[str] = None) -> Artwork:
        """Combine artworks into one, keeping their files' own coordinates.

        The result takes the first artwork's placement and area, and starts
        uncropped: its members keep their own crops, so nothing is baked in and
        `split` can undo this exactly.
        """
        if len(ids) < 2:
            raise ArtworkError("pick at least two artworks to merge")
        parts = [self.get(i) for i in ids]
        if any(p.kind != SVG for p in parts):
            raise ArtworkError(
                "Only SVG drawings can be combined. Use a region to group "
                "text, photos, CAD and generators.")
        if any(p.effects for p in parts):
            raise ArtworkError(
                "Put these drawings in a region to keep their effects, or remove "
                "their effects before combining the SVG files.")

        first = parts[0]
        merged = Artwork(
            id=self._new_id(),
            name=self._unique_name(name or f"{first.name} +{len(parts) - 1}"),
            members=[m for p in parts for m in p.members],
            area=first.area,
            order=min(p.order for p in parts),
        )
        merged.set_placement(first.placement())
        for p in parts:
            del self.items[p.id]
        self.items[merged.id] = merged
        return merged

    def split(self, aid: str) -> List[Artwork]:
        """Undo a merge: each member becomes an artwork again, crop and all."""
        art = self.get(aid)
        if not art.merged:
            raise ArtworkError(f"{art.name!r} is a single file - there is nothing to split")
        if art.effects:
            raise ArtworkError(
                "Remove this drawing's effects before separating its files. "
                "You can apply shared effects to their region.")
        out: List[Artwork] = []
        del self.items[aid]
        for i, m in enumerate(art.members):
            piece = Artwork(id=self._new_id(), name=self._unique_name(m.name),
                            members=[m], area=art.area, order=art.order + i)
            piece.set_placement(art.placement())
            self.items[piece.id] = piece
            out.append(piece)
        return out

    # --- serialisation ---

    def to_list(self) -> List[Dict]:
        return [a.to_dict() for a in self.ordered()]

    @classmethod
    def from_list(cls, rows: Optional[Sequence[Dict]]) -> "ArtworkSet":
        return cls(Artwork.from_dict(r) for r in (rows or ()))
