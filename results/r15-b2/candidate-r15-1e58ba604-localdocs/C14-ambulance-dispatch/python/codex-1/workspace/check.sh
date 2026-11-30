#!/bin/sh
set -eu
cd "$(dirname "$0")"

dispatch_python=${DISPATCH_PYTHON:-.venv/bin/python}
mkdir -p .dex/definitions
dexcli visualize dispatch_flow.py --json --out .dex/definitions/AmbulanceDispatchFlow
"$dispatch_python" -m py_compile dispatch_flow.py controller.py
"$dispatch_python" - <<'PY'
import json
from pathlib import Path

from dex import Registry
from dispatch_flow import AmbulanceDispatchFlow, DispatchServices

path = Path(".dex/definitions/AmbulanceDispatchFlow.json")
definition = json.loads(path.read_text())
if definition["schemaVersion"] != "2.0" or not definition["valid"]:
    raise SystemExit(definition["diagnostics"])
Registry([AmbulanceDispatchFlow(DispatchServices(""))], allow_async_handlers=True)
print("FDG 2.0 and Worker registration definitions are valid.")
PY
