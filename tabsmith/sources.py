"""Where a page comes from, and where its raw text is kept.

Fetching and parsing are separated by a cache on disk. A page is pulled once;
every re-parse afterwards - a parser fix, a different setting, a test - reads the
cached copy. That keeps the loop fast, keeps re-runs off someone's server, and
makes the transcription reproducible after the fact.
"""
from __future__ import annotations

import hashlib
import pathlib
import re
import unicodedata
from dataclasses import dataclass
from typing import Optional
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent.parent
TABS_DIR = ROOT / "data" / "tabs"
RAW_DIR = TABS_DIR / "_raw"

# Some sites serve a stripped page to anything that looks automated. Asking as a
# browser is about getting the same page a person would see, not about hiding.
HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                   "AppleWebKit/537.36 (KHTML, like Gecko) "
                   "Chrome/124.0 Safari/537.36"),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

TIMEOUT = 20.0


class FetchError(RuntimeError):
    pass


@dataclass
class Page:
    text: str
    origin: str
    slug: str
    is_html: bool


def slugify(value: str, fallback: str = "tab") -> str:
    """A short, stable, filesystem-safe name."""
    value = unicodedata.normalize("NFKD", value)
    value = value.encode("ascii", "ignore").decode("ascii").lower()
    value = re.sub(r"[^a-z0-9]+", "-", value).strip("-")
    value = re.sub(r"-{2,}", "-", value)
    # Trim after truncating too, or a cut that lands on a hyphen leaves one
    # dangling on the end of the filename.
    return ((value or fallback)[:60]).strip("-") or fallback


def slug_for_url(url: str) -> str:
    """Name a URL by its path, with a hash so two similar paths cannot collide."""
    parsed = urlparse(url)
    stem = pathlib.PurePosixPath(parsed.path).stem or parsed.netloc
    digest = hashlib.sha1(url.encode("utf-8")).hexdigest()[:6]
    return f"{slugify(stem)}-{digest}"


def load(target: str, refresh: bool = False) -> Page:
    """Read a URL or a local file into text, caching a fetched page."""
    if re.match(r"^https?://", target, re.I):
        return _load_url(target, refresh=refresh)
    return _load_file(target)


def _load_file(target: str) -> Page:
    path = pathlib.Path(target).expanduser()
    if not path.is_file():
        raise FetchError(f"{target} is not a file")
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        raise FetchError(f"{path} could not be read: {exc}") from None
    return Page(text=text, origin=str(path), slug=slugify(path.stem),
                is_html=path.suffix.lower() in (".html", ".htm"))


def _load_url(url: str, refresh: bool) -> Page:
    slug = slug_for_url(url)
    cached = RAW_DIR / f"{slug}.html"
    if cached.is_file() and not refresh:
        return Page(text=cached.read_text(encoding="utf-8", errors="replace"),
                    origin=url, slug=slug, is_html=True)
    try:
        import httpx
    except ImportError:
        raise FetchError(
            "httpx is not installed; run pip install -r requirements.txt") from None
    try:
        with httpx.Client(follow_redirects=True, timeout=TIMEOUT,
                          headers=HEADERS) as client:
            resp = client.get(url)
            resp.raise_for_status()
            text = resp.text
    except Exception as exc:                                     # noqa: BLE001
        raise FetchError(f"could not fetch {url}: {exc}") from None
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    cached.write_text(text, encoding="utf-8")
    return Page(text=text, origin=url, slug=slug, is_html=True)


def tab_path(slug: str) -> pathlib.Path:
    return TABS_DIR / f"{slug}.json"


def write_tab(slug: str, text: str) -> pathlib.Path:
    TABS_DIR.mkdir(parents=True, exist_ok=True)
    path = tab_path(slug)
    path.write_text(text, encoding="utf-8")
    return path


def list_tabs() -> list:
    if not TABS_DIR.is_dir():
        return []
    return sorted(p.stem for p in TABS_DIR.glob("*.json"))
