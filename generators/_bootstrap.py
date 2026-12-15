"""Let a generator import the `_fretboard` library sitting beside it.

Poiesis loads a generator by `compile()` + `exec()` into a module it never puts
in `sys.modules`, and it never touches `sys.path`. A sibling import therefore
does not work by default. It *appears* to, for a shared generator, because
`run.sh` happens to put `poiesis_v01` on the path and `generators/` happens to be
a namespace package - but that accident does not hold for a generator copied into
`projects/<slug>/generators/`, which is exactly where a generator ends up once
you take it over for a piece.

So each generator says where it lives, explicitly:

    import pathlib, sys
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
    import _bootstrap; _bootstrap.freshen()
    from _fretboard import ...

`__file__` is set by the loader, so this resolves correctly in either scope.

`freshen()` exists because of the other half of the same design. Poiesis re-execs
a generator whenever its own file changes, but the library it imports is cached
in `sys.modules` like any module - so editing `_fretboard/board.py` would change
nothing until you also touched the generator. Dropping the cached modules when
any file under the package is newer than the last import restores the
save-and-look loop the generators README promises.
"""
from __future__ import annotations

import pathlib
import sys

PACKAGE = "_fretboard"

_stamp = {}


def _newest(root: pathlib.Path) -> float:
    newest = 0.0
    try:
        for p in root.rglob("*.py"):
            try:
                newest = max(newest, p.stat().st_mtime_ns / 1e9)
            except OSError:
                continue
    except OSError:
        pass
    return newest


def freshen(package: str = PACKAGE) -> bool:
    """Drop the cached library if any of its files changed. True if it did."""
    here = pathlib.Path(__file__).resolve().parent
    root = here / package
    if not root.is_dir():
        return False
    newest = _newest(root)
    if _stamp.get(package) == newest:
        return False
    changed = package in _stamp
    _stamp[package] = newest
    if changed:
        for name in [n for n in sys.modules
                     if n == package or n.startswith(package + ".")]:
            del sys.modules[name]
    return changed
