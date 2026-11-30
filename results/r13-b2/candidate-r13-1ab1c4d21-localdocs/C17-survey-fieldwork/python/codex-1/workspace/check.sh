#!/bin/sh
set -eu
cd "$(dirname "$0")"
python_executable=${PYTHON:-.venv/bin/python}
mkdir -p .local/graphs
"$python_executable" -m py_compile controller.py fieldwork.py panel_service.py study.py
dexcli visualize fieldwork.py --flow FieldworkFlow --json --out .local/graphs/FieldworkFlow
dexcli visualize study.py --flow StudyFlow --json --out .local/graphs/StudyFlow
"$python_executable" - <<'PY'
import json
from pathlib import Path

for path in (Path(".local/graphs/FieldworkFlow.json"), Path(".local/graphs/StudyFlow.json")):
    graph = json.loads(path.read_text())
    if graph.get("valid") is not True or graph.get("schemaVersion") != "2.0":
        raise SystemExit(f"Invalid FDG 2.0 definition: {path}")
PY
