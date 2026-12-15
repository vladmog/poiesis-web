#!/usr/bin/env bash
# Launch Poiesis. Pass --mock to run without an AxiDraw attached.
set -euo pipefail
cd "$(dirname "$0")"
exec .venv/bin/python -m poiesis "$@"
