#!/bin/sh
set -eu
cd "$(dirname "$0")"
python_bin=${PYTHON_BIN:-.venv/bin/python}
mkdir -p .dex/definitions
"$python_bin" -m compileall -q adoption.py home_visit.py controller.py
dexcli visualize adoption.py --python "$python_bin" --json --out .dex/definitions/adoption
dexcli visualize home_visit.py --python "$python_bin" --json --out .dex/definitions/home-visit
"$python_bin" - <<'PY'
import json
from pathlib import Path

for name in ("adoption.json", "home-visit.json"):
    graph = json.loads((Path(".dex/definitions") / name).read_text())
    if not graph["valid"]:
        raise SystemExit(f"{name} has blocking diagnostics")
PY
