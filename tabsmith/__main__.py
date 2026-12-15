"""The command line: page in, `poiesis.tab/1` file out."""
from __future__ import annotations

import argparse
import datetime
import sys
from typing import Optional

from . import extract, llm, sources
from .parse import parse as parse_tab
from .model import TabError, validate

# Below this, the deterministic parser is not trusted and the model is asked.
CONFIDENCE_FLOOR = 0.92


def _now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).replace(
        microsecond=0).isoformat()


def cmd_fetch(args) -> int:
    try:
        page = sources.load(args.target, refresh=args.refresh)
    except sources.FetchError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    title = extract.title_of(page.text) if page.is_html else ""
    text = extract.best(page.text, is_html=page.is_html)

    doc, confidence = parse_tab(text)
    used = "parse"

    if confidence < CONFIDENCE_FLOOR or not doc.systems:
        if args.no_llm:
            print(f"note: confidence {confidence:.2f} is low, but --no-llm was "
                  f"given; keeping the parsed result", file=sys.stderr)
        elif not llm.available():
            print("note: confidence is low and the model fallback is "
                  "unavailable (no key, or anthropic not installed)",
                  file=sys.stderr)
        else:
            print(f"note: confidence {confidence:.2f} is low; asking "
                  f"{llm.MODEL} to clean the page", file=sys.stderr)
            try:
                cleaned, payload = llm.transcribe(text, hint_title=title)
                doc2, conf2 = parse_tab(cleaned)
                if doc2.systems and conf2 >= confidence:
                    doc, confidence, used = doc2, conf2, "llm"
                    title = payload.get("title") or title
                    doc.artist = payload.get("artist") or ""
                    if payload.get("capo"):
                        doc.capo = int(payload["capo"])
                else:
                    print("note: the model's version was no better; keeping "
                          "the parsed result", file=sys.stderr)
            except llm.LLMUnavailable as exc:
                print(f"note: fallback unavailable: {exc}", file=sys.stderr)

    doc.method = used
    doc.confidence = confidence
    doc.title = args.title or doc.title or title
    doc.source_url = page.origin
    doc.fetched_at = _now()

    try:
        validate(doc)
    except TabError as exc:
        print(f"error: nothing usable was found - {exc}", file=sys.stderr)
        return 2

    slug = args.slug or sources.slugify(doc.title or page.slug, page.slug)
    path = sources.write_tab(slug, doc.dumps())
    print(f"{slug}  {len(doc.systems)} systems, {doc.event_count} notes, "
          f"{doc.strings} strings, via {used} ({confidence:.2f})")
    print(f"wrote {path}")
    return 0


def cmd_ls(args) -> int:
    slugs = sources.list_tabs()
    if not slugs:
        print("no tabs yet - run: python -m tabsmith fetch <url|file>")
        return 0
    for slug in slugs:
        try:
            doc = _read(slug)
        except TabError as exc:
            print(f"{slug:<32} broken: {exc}")
            continue
        print(f"{slug:<32} {doc.title[:34]:<36} "
              f"{len(doc.systems):>3} sys  {doc.event_count:>5} notes  "
              f"{doc.strings}-string  {doc.method}")
    return 0


def _read(slug: str):
    from .model import loads
    path = sources.tab_path(slug)
    if not path.is_file():
        raise TabError(f"no tab called {slug!r}")
    return loads(path.read_text(encoding="utf-8"))


def cmd_show(args) -> int:
    try:
        doc = _read(args.slug)
    except TabError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(f"{doc.title or '(untitled)'}"
          + (f" - {doc.artist}" if doc.artist else ""))
    print(f"tuning {' '.join(doc.tuning)}"
          + (f"  capo {doc.capo}" if doc.capo else ""))
    print(f"{len(doc.systems)} systems, {doc.event_count} notes, "
          f"via {doc.method} ({doc.confidence:.2f})")
    print(f"source {doc.source_url}")
    if args.render:
        print()
        for i, system in enumerate(doc.systems):
            if system.label:
                print(f"[{system.label}]")
            for line in _render(doc, system):
                print(line)
            print()
    return 0


def _render(doc, system) -> list:
    """Draw the system back as ASCII - the cheapest possible check on a parse."""
    names = [t[0].lower() if i == 0 else t[0] for i, t in enumerate(doc.tuning)]
    rows = [["-"] * system.width for _ in doc.tuning]
    for ev in system.events:
        text = "x" if ev.fret < 0 else str(ev.fret)
        for k, ch in enumerate(text):
            if ev.col + k < system.width:
                rows[ev.string][ev.col + k] = ch
    return [f"{names[i]}|{''.join(row)}|" for i, row in enumerate(rows)]


def cmd_validate(args) -> int:
    try:
        _read(args.slug)
    except TabError as exc:
        print(f"{args.slug}: {exc}", file=sys.stderr)
        return 1
    print(f"{args.slug}: ok")
    return 0


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(
        prog="python -m tabsmith",
        description="Turn a page of guitar or bass tab into a poiesis.tab/1 file.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    f = sub.add_parser("fetch", help="read a URL or a saved file and write a tab")
    f.add_argument("target", help="an http(s) URL, or a local .html/.txt file")
    f.add_argument("--slug", help="name the output file (default: from the title)")
    f.add_argument("--title", help="override the title")
    f.add_argument("--no-llm", action="store_true",
                   help="never call the model, however messy the page is")
    f.add_argument("--refresh", action="store_true",
                   help="re-fetch instead of using the cached page")
    f.set_defaults(func=cmd_fetch)

    l = sub.add_parser("ls", help="list the tabs on disk")
    l.set_defaults(func=cmd_ls)

    s = sub.add_parser("show", help="describe one tab")
    s.add_argument("slug")
    s.add_argument("--render", action="store_true",
                   help="draw it back as ASCII, to eyeball the parse")
    s.set_defaults(func=cmd_show)

    v = sub.add_parser("validate", help="check one tab against the schema")
    v.add_argument("slug")
    v.set_defaults(func=cmd_validate)

    args = ap.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
