"""Plot a guitar or bass tab transcribed by tabsmith."""

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import _bootstrap                                                  # noqa: E402
_bootstrap.freshen()
from _fretboard import geom, layout, stroke_text, tabdoc, tabstaff  # noqa: E402

NAME = "Guitar tab"
DESCRIPTION = "Tablature from a poiesis.tab/1 file, or pasted straight in."
SPACE = "area-local"

PARAMS = [
    {"key": "tab", "type": "string", "label": "Tab", "default": "",
     "hint": "The name tabsmith printed, e.g. practice-scale. "
             "Run: python -m tabsmith ls"},
    {"key": "paste", "type": "string", "label": "Or paste tab", "default": "",
     "multiline": True,
     "hint": "ASCII tab typed straight in. Overrides the name above."},
    {"key": "size", "type": "float", "label": "Number size (in)", "default": 0.09,
     "min": 0.03, "max": 0.4, "step": 0.005},
    {"key": "string_gap", "type": "float", "label": "String gap (in)",
     "default": 0.16, "min": 0.05, "max": 0.6, "step": 0.005},
    {"key": "system_gap", "type": "float", "label": "System gap (in)",
     "default": 0.28, "min": 0.0, "max": 2.0, "step": 0.01},
    {"key": "shrink_to_fit", "type": "bool", "label": "Shrink to fit",
     "default": True,
     "hint": "Reduce the staff until the whole piece lands on one area."},
    {"key": "show_title", "type": "bool", "label": "Title", "default": True},
    {"key": "show_techniques", "type": "bool", "label": "Techniques",
     "default": True, "hint": "Hammer-ons, slides, bends and vibrato."},
    {"key": "start_system", "type": "int", "label": "First system", "default": 0,
     "min": 0, "max": 999,
     "hint": "Skip this many systems - how a long piece spans several sheets."},
    {"key": "max_systems", "type": "int", "label": "Systems", "default": 0,
     "min": 0, "max": 999, "hint": "0 draws as many as fit."},
    {"key": "font", "type": "choice", "label": "Font", "default": "futural",
     "choices": [["futural", "Sans"], ["futuram", "Sans Bold"],
                 ["timesr", "Serif"], ["rowmand", "Roman"]]},
    {"key": "margin", "type": "float", "label": "Margin (in)", "default": 0.25,
     "min": 0.0, "max": 2.0, "step": 0.05},
]


def generate(p, ctx):
    """Draw the tab into the drawing area's own inches.

    Nothing here fetches or transcribes: a generator is re-run every time the
    project opens, so the network and the model belong in `tabsmith`, once,
    ahead of time. This only ever reads what that already wrote.
    """
    if p.paste.strip():
        doc = _from_paste(p.paste)
    elif p.tab.strip():
        doc = tabdoc.load(p.tab.strip())
    else:
        return _hint(ctx)

    width = max(0.2, ctx.width - 2 * p.margin)
    height = max(0.2, ctx.height - 2 * p.margin)

    style = tabstaff.StaffStyle(string_gap=p.string_gap, size=p.size,
                                font=p.font, techniques=p.show_techniques)
    if p.shrink_to_fit:
        style = layout.fit_style(doc, width, height, style, p.system_gap,
                                 p.show_title, p.size * 1.8)

    page = layout.flow(doc, width, height, style,
                       system_gap=p.system_gap, title=p.show_title,
                       title_size=p.size * 1.8, start=p.start_system,
                       max_systems=p.max_systems)
    if not page.polys:
        return _hint(ctx)
    return geom.translate(page.polys, p.margin, p.margin)


def _from_paste(text):
    """Read pasted ASCII without tabsmith, so the in-app loop stays instant."""
    doc = _MiniDoc(text)
    if not doc.systems:
        raise ValueError("no tab lines found in the pasted text")
    return doc


def _hint(ctx):
    """Something to look at before a tab has been chosen."""
    msg = "set a tab name, or paste tab"
    size = min(0.18, ctx.width / (len(msg) * 0.75))
    return stroke_text.text(msg, ctx.width / 2, ctx.height / 2, size,
                            anchor="middle", baseline="middle")


class _MiniDoc(tabdoc.TabDoc):
    """A TabDoc built from pasted text rather than a file.

    Deliberately a plain reader, not a copy of tabsmith's parser: pasted text is
    something you typed and can see, so the elaborate confidence machinery that
    exists for scraped pages has nothing to do here.
    """

    def __init__(self, text):
        rows, tuning = _read_paste(text)
        self.title = ""
        self.artist = ""
        self.source_url = ""
        self.capo = 0
        self.method = "paste"
        self.tuning = tuning
        self.systems = rows


# The technique characters ASCII tab uses, as tabsmith.model lists them.
TECHNIQUES = "hpbr/\\~xts"


def _read_paste(text):
    import re
    lines = [ln.rstrip() for ln in text.replace("\t", "    ").splitlines()]
    groups, run = [], []
    for ln in lines:
        body = ln.split("|", 1)[1] if "|" in ln[:4] else ln
        if body.count("-") >= 4:
            run.append(ln)
        else:
            if len(run) >= 2:
                groups.append(run)
            run = []
    if len(run) >= 2:
        groups.append(run)

    systems = []
    strings = 0
    for group in groups:
        offset = max((ln.index("|") + 1 if "|" in ln[:4] else 0) for ln in group)
        events = []
        for row, ln in enumerate(group):
            body = ln[offset:]
            for m in re.finditer(r"\d+|[xX]", body):
                token = m.group(0)
                if token in "xX":
                    events.append(tabdoc.Event(m.start(), row, tabdoc.MUTED, "x"))
                    continue
                # The character in front of a number says how it is reached, the
                # same way tabsmith reads it - so a pasted tab and a transcribed
                # one draw their hammer-ons and slides alike.
                before = body[m.start() - 1] if m.start() else ""
                tech = before if before in TECHNIQUES else None
                # Also as tabsmith reads it: two digits are a fret only if a real
                # instrument has one; longer runs are single-digit notes.
                if len(token) == 2 and token[0] != "0" and int(token) <= 24:
                    events.append(tabdoc.Event(m.start(), row, int(token), tech))
                else:
                    for k, ch in enumerate(token):
                        events.append(tabdoc.Event(m.start() + k, row, int(ch),
                                                   tech if k == 0 else None))
        if not events:
            continue
        events.sort(key=lambda e: (e.col, e.string))
        strings = max(strings, len(group))
        systems.append(tabdoc.System(max(e.col for e in events) + 1, None,
                                     events, []))
    standard = ["E4", "B3", "G3", "D3", "A2", "E2"]
    bass = ["G2", "D2", "A1", "E1"]
    tuning = bass if strings == 4 else standard[:strings] or standard
    return systems, tuning


if __name__ == "__main__":
    # A generator imports nothing from the app, so it runs on its own.
    import types

    params = {q["key"]: q["default"] for q in PARAMS}
    params["tab"] = (tabdoc.available() or [""])[0]
    ctx = types.SimpleNamespace(width=7.5, height=10.0)
    polys = generate(types.SimpleNamespace(**params), ctx)
    print(f"{len(polys)} polylines, bbox "
          f"{[round(v, 3) for v in geom.bbox(polys)]}")
