"""Launch the Poiesis server."""
from __future__ import annotations

import argparse
import os
import threading
import webbrowser


def main() -> None:
    ap = argparse.ArgumentParser(prog="poiesis", description="AxiDraw control interface")
    ap.add_argument("--port", type=int, default=8710)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--mock", action="store_true",
                    help="simulate the plotter; no AxiDraw needed")
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--exit-with-browser", action="store_true",
                    help="quit when the browser page is closed (not mid-plot)")
    args = ap.parse_args()

    import uvicorn

    from .server import create_app

    mock = args.mock or os.environ.get("POIESIS_MOCK") == "1"
    app = create_app(mock=mock, exit_with_browser=args.exit_with_browser)

    url = f"http://{args.host}:{args.port}/"
    print(f"Poiesis{'  [MOCK]' if mock else ''} -> {url}")
    if not mock:
        print("Park the AxiDraw carriage at the home corner before connecting.")
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()

    if args.exit_with_browser:
        print("Closing the browser page will stop this server.")
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
