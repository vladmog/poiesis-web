"""Find the tab inside a web page.

No per-site knowledge lives here on purpose. A tab page is mostly navigation,
comments and advertising wrapped around one block of monospaced text, and that
block is recognisable by its own shape - runs of dashes with digits in them -
rather than by the class name whichever site happened to give it. Ranking every
candidate by how tab-like it is finds that block on pages this was never written
for, and degrades into "hand it to the model" rather than breaking when a site
redesigns.
"""
from __future__ import annotations

import html
import json
import re
from typing import List, Tuple

# A line of tab: mostly dashes, with fret numbers laid into it.
_TAB_LINE = re.compile(r"^[^\n]{0,12}?[|:]?[-\d hpbrxts/\\~()<>\[\]|.*+]{8,}$")
# Two dashes, not three: a *busy* line has a note every few columns and never
# holds a longer run, so a stricter rule would score the densest tab as prose.
# `_TAB_LINE` above is what actually keeps ordinary sentences out.
_DASH_RUN = re.compile(r"-{2,}")

# Inline markers some sites wrap around tab and chord runs. Stripping them is
# safe anywhere: square-bracketed tags are not tab notation on any page.
_MARKER_RE = re.compile(r"(?i)\[/?(?:tab|ch|chord)\]")


# Long enough to skip ordinary JSON values, short enough for a brief excerpt.
# The dash-run test below is what does the real filtering.
_MIN_JSON = 60


def _json_strings(text: str):
    """Every long quoted string in `text` that could be holding tab."""
    for m in re.finditer(r'"((?:[^"\\]|\\.){%d,})"' % _MIN_JSON, text):
        raw = m.group(1)
        if "---" not in raw and "\\u002D\\u002D" not in raw:
            continue
        try:
            yield json.loads(f'"{raw}"')
        except ValueError:
            continue


def _strip_tags(fragment: str) -> str:
    fragment = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", fragment)
    fragment = re.sub(r"(?i)<br\s*/?>", "\n", fragment)
    fragment = re.sub(r"(?i)</(p|div|pre|tr|li|h[1-6])>", "\n", fragment)
    fragment = re.sub(r"(?s)<[^>]+>", "", fragment)
    return html.unescape(fragment)


def score(text: str) -> float:
    """How much of this block looks like tab notation."""
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if len(lines) < 2:
        return 0.0
    hits = sum(1 for ln in lines if _TAB_LINE.match(ln.rstrip()) and _DASH_RUN.search(ln))
    return hits / len(lines)


def blocks(page_text: str, is_html: bool = True) -> List[Tuple[float, str]]:
    """Every candidate block, best first, as (score, text)."""
    if not is_html:
        return [(score(page_text), page_text)] if page_text.strip() else []

    found: List[str] = []

    # A <pre> is what a well-behaved page uses, so it is tried first.
    for m in re.finditer(r"(?is)<pre\b[^>]*>(.*?)</pre>", page_text):
        found.append(_strip_tags(m.group(1)))

    # Several sites hand the tab to their front end inside embedded JSON. Any
    # long JSON string holding dash runs is worth unescaping and looking at.
    found.extend(_strip_tags(t) for t in _json_strings(page_text))

    # That JSON is often parked in an HTML attribute, where every quote of it is
    # written `&quot;`. Unescaping the whole document first is what finds it, and
    # costs nothing on pages that keep their JSON in a <script>.
    unescaped = html.unescape(page_text)
    if unescaped != page_text:
        found.extend(_strip_tags(t) for t in _json_strings(unescaped))

    # Otherwise fall back to the whole document with its markup taken off.
    stripped = _strip_tags(page_text)
    found.append(stripped)

    scored = []
    seen = set()
    for text in found:
        text = _MARKER_RE.sub("", text)
        text = text.replace("\r\n", "\n").replace("\r", "\n").strip("\n")
        key = text.strip()
        if not key or key in seen:
            continue
        seen.add(key)
        s = score(text)
        if s > 0:
            scored.append((s, text))
    scored.sort(key=lambda p: (-p[0], -len(p[1])))
    return scored


def best(page_text: str, is_html: bool = True) -> str:
    """The most tab-like block, or the whole text if nothing stood out."""
    found = blocks(page_text, is_html)
    if not found:
        return page_text if not is_html else _strip_tags(page_text)
    return found[0][1]


def title_of(page_text: str) -> str:
    m = re.search(r"(?is)<title\b[^>]*>(.*?)</title>", page_text)
    if not m:
        return ""
    text = html.unescape(_strip_tags(m.group(1))).strip()
    # Site names trail the real title behind a dash or pipe.
    return re.split(r"\s+[|–—-]\s+", text)[0].strip()[:120]
