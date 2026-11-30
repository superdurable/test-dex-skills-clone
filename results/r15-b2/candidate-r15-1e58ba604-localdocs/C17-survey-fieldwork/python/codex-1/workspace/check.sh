#!/bin/sh
set -eu

mkdir -p .local/graphs
python -m compileall -q survey
dexcli visualize survey/fieldwork.py --json --out .local/graphs/FieldworkFlow
dexcli visualize survey/study.py --json --out .local/graphs/StudyFlow
python - <<'PY'
import json
from pathlib import Path

for name in ("FieldworkFlow", "StudyFlow"):
    graph = Path(".local/graphs", f"{name}.json")
    if json.loads(graph.read_text())["valid"] is not True:
        raise SystemExit(f"Invalid Flow definition: {graph}")
PY
