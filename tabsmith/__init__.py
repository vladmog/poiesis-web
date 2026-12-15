"""Turn a page of guitar or bass tab into a file a generator can draw.

`tabsmith` is the scraping and transcribing half of the tab feature. It is a tool
you run, never something the app imports: the network and the model are paid for
once, here, and what lands on disk is a plain `poiesis.tab/1` JSON file. The
drawing half only ever reads that file, which is what keeps opening a project
fast, offline and deterministic.

    python -m tabsmith fetch <url|file>
    python -m tabsmith ls
    python -m tabsmith show <slug>
"""
from .model import SCHEMA, TabDoc, TabError, loads, validate       # noqa: F401
from .parse import parse as parse_tab                              # noqa: F401

# Deliberately not `from .parse import parse`: that would rebind the name
# `tabsmith.parse` from the submodule to the function inside it, and any later
# `from . import parse` would silently get the function instead of the module.
__all__ = ["SCHEMA", "TabDoc", "TabError", "loads", "validate", "parse_tab"]
