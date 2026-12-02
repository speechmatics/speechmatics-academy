#!/bin/bash
# Double-click to start Speechmatics Bulk Transcribe in your browser.
# The first start sets up Python packages (about a minute); later starts open straight away.
cd "$(dirname "$0")/python" || exit 1

fail() {
  echo
  echo "$1"
  read -r -p "Press Return to close." _
  exit 1
}

if [ ! -x .venv/bin/python ] || ! cmp -s requirements.txt .venv/requirements.installed; then
  echo "Setting up Speechmatics Bulk Transcribe - about a minute the first time..."
  if command -v uv >/dev/null 2>&1; then
    [ -x .venv/bin/python ] || uv venv --quiet --python 3.12 .venv || fail "Could not create the Python environment."
    uv pip install --quiet --python .venv/bin/python -r requirements.txt || fail "Could not install the app's packages."
  else
    PY=""
    for candidate in python3.13 python3.12 python3.11 python3; do
      if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'; then
        PY="$candidate"
        break
      fi
    done
    [ -n "$PY" ] || fail "Python 3.11 or newer is needed. Install it from https://www.python.org/downloads/ and double-click this file again."
    [ -x .venv/bin/python ] || "$PY" -m venv .venv || fail "Could not create the Python environment."
    .venv/bin/python -m pip install --quiet --disable-pip-version-check -r requirements.txt || fail "Could not install the app's packages."
  fi
  cp requirements.txt .venv/requirements.installed
fi

.venv/bin/python server.py || fail "The app stopped with an error (see above)."
