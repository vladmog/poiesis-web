"""Publish a staged file at a new name without overwriting existing data."""
import os
import shutil
from pathlib import Path


def publish_new_file(source: Path, target: Path) -> None:
    if hasattr(os, "link"):
        os.link(source, target)
        return

    # Browser Studio serializes all file operations in a single worker.
    # Exclusive create also preserves collision detection in its filesystem.
    with source.open("rb") as src:
        dst = target.open("xb")
        try:
            with dst:
                shutil.copyfileobj(src, dst)
        except OSError:
            target.unlink(missing_ok=True)
            raise
