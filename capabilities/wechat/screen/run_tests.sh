#!/bin/sh
# Run the wxscreen unit tests (synthetic screens, fake OCR, fake X).
# Needs Python >= 3.12 with numpy (requirements.txt). Use PYTHON=... to pick
# an interpreter, e.g. a venv outside the repository:
#   python3 -m venv /tmp/wxscreen-venv && /tmp/wxscreen-venv/bin/pip install -r requirements.txt
#   PYTHON=/tmp/wxscreen-venv/bin/python ./run_tests.sh
set -eu
cd "$(dirname "$0")"
PY=${PYTHON:-python3}
# Without numpy the tests cannot run at all: say SKIP plainly (not a pass) and
# exit 0, so `node --run test` on a machine without numpy still runs the rest.
if ! "$PY" -I -c 'import numpy' 2>/dev/null; then
  echo "SKIP wxscreen tests: $PY has no numpy (0 tests run); see the comment at the top of this script"
  exit 0
fi
exec "$PY" -I -m unittest discover "$@"
