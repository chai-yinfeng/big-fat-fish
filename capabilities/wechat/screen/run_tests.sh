#!/bin/sh
# Run the wxscreen unit tests (synthetic screens, fake OCR, fake X).
# Needs Python >= 3.12 with numpy (requirements.txt). Use PYTHON=... to pick
# an interpreter, e.g. a venv outside the repository:
#   python3 -m venv /tmp/wxscreen-venv && /tmp/wxscreen-venv/bin/pip install -r requirements.txt
#   PYTHON=/tmp/wxscreen-venv/bin/python ./run_tests.sh
set -eu
cd "$(dirname "$0")"
PY=${PYTHON:-python3}
if ! "$PY" -I -c 'import numpy' 2>/dev/null; then
  echo "run_tests.sh: $PY has no numpy; see the comment at the top of this script" >&2
  exit 2
fi
exec "$PY" -I -m unittest discover "$@"
