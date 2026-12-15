"""Knowing whether the browser is still there.

Liveness is a socket the page holds open, not something the page has to remember
to report. A closing tab drops the connection whether or not it gets to run any
script, which a pagehide beacon does not survive; a backgrounded tab keeps it, so
tab-switching is not mistaken for leaving.
"""
from __future__ import annotations

import asyncio
import os
import signal
import time
from typing import Optional, Set

from fastapi import FastAPI, WebSocket

from ._common import state

# How long the page has to come back before a "the page is going away" beacon is
# taken to mean the browser is gone for good. A reload sends that beacon too,
# and answers well inside this.
BROWSER_GRACE = 5.0


class Liveness:
    """Which pages are connected, and when the last one left."""

    def __init__(self) -> None:
        self.live: Set[WebSocket] = set()
        self.armed_at: Optional[float] = None
        self.warned = False

    def here(self) -> None:
        self.armed_at = None
        self.warned = False

    def gone(self) -> None:
        if not self.live:
            self.armed_at = time.monotonic()


def register(app: FastAPI, exit_with_browser: bool = False) -> None:
    watch = Liveness()
    app.state.liveness = watch

    @app.websocket("/api/live")
    async def live_socket(ws: WebSocket):
        await ws.accept()
        watch.live.add(ws)
        watch.here()
        try:
            while True:            # the page never sends; this waits for the close
                await ws.receive_text()
        except Exception:
            pass
        finally:
            watch.live.discard(ws)
            watch.gone()

    @app.get("/api/status")
    async def status():
        watch.here()
        studio = state()
        return {**studio.device.status(), "document_version": studio.document_version()}

    @app.post("/api/bye")
    async def bye():
        """Best-effort pagehide beacon. The socket closing is what we rely on."""
        watch.gone()
        return {"ok": True}

    @app.on_event("startup")
    async def watch_browser():
        if not exit_with_browser:
            return

        async def loop():
            while True:
                await asyncio.sleep(0.5)
                if watch.live or watch.armed_at is None:
                    continue
                if time.monotonic() - watch.armed_at < BROWSER_GRACE:
                    continue
                # Never pull the rug out from under a plot in progress. Stay
                # armed: the plot finishes, or a browser comes back and disarms.
                if state().device.plot.running:
                    if not watch.warned:
                        print("Browser closed, but a PLOT IS RUNNING - "
                              "the server is staying up until it finishes.", flush=True)
                        watch.warned = True
                    continue
                print("Browser closed - stopping the Poiesis server.", flush=True)
                os.kill(os.getpid(), signal.SIGTERM)
                return

        asyncio.create_task(loop())
