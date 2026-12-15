"""Driving the plotter: where it is, where it goes, and the pen.

Every device call blocks, so each one is handed to a worker thread rather than
stalling the event loop. The state machine lives in `poiesis.device`; this only
translates it to and from JSON.
"""
from __future__ import annotations

from fastapi import FastAPI
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from ._common import busy, state
from ..device import DeviceError


class ConnectReq(BaseModel):
    target: str


class JogReq(BaseModel):
    dx: float = 0.0
    dy: float = 0.0


class GotoReq(BaseModel):
    x: float
    y: float


class PenReq(BaseModel):
    action: str = "toggle"     # up | down | toggle


class MotorsReq(BaseModel):
    on: bool
    assert_unmoved: bool = False


def register(app: FastAPI) -> None:

    async def run(fn, *args):
        try:
            return await run_in_threadpool(fn, *args)
        except DeviceError as exc:
            raise busy(exc)

    @app.post("/api/connect")
    async def connect(req: ConnectReq | None = None):
        return await run(state().device.connect, req.target if req else None)

    @app.post("/api/disconnect")
    async def disconnect():
        return await run(state().device.disconnect)

    @app.post("/api/jog")
    async def jog(req: JogReq):
        return await run(state().device.jog, req.dx, req.dy)

    @app.post("/api/goto")
    async def goto(req: GotoReq):
        return await run(state().device.goto, req.x, req.y)

    @app.post("/api/pen")
    async def pen(req: PenReq):
        if req.action == "toggle":
            return await run(state().device.toggle_pen)
        return await run(state().device.set_pen, req.action == "up")

    @app.post("/api/motors")
    async def motors(req: MotorsReq):
        if req.on:
            return await run(state().device.enable_motors, req.assert_unmoved)
        return await run(state().device.disable_motors)

    @app.post("/api/home")
    async def home():
        return await run(state().device.walk_home)

    @app.post("/api/reset_to_home")
    async def reset_to_home():
        return await run(state().device.reset_to_home)

    @app.post("/api/pen_test")
    async def pen_test():
        """Drop and raise the pen at the current heights, to dial them in."""
        def go():
            import time as _t
            state().device.set_pen(False)
            _t.sleep(0.8)
            return state().device.set_pen(True)

        return await run(go)
