#!/bin/sh
set -eu
shelter_python=${SHELTER_PYTHON:-.venv/bin/python}
mkdir -p .local/graphs
"$shelter_python" -m compileall -q adoption.py home_visit.py controller.py
dexcli visualize adoption.py --language python --flow AdoptionApplicationFlow --json --out .local/graphs/adoption
dexcli visualize home_visit.py --language python --flow HomeVisitFlow --json --out .local/graphs/home-visit
"$shelter_python" - <<'PY'
import asyncio
import json
from pathlib import Path

from controller import runtime


async def check_registry():
    async with runtime("127.0.0.1:8801", Path(".local/check-cache")):
        pass


for name in ("adoption", "home-visit"):
    path = Path(f".local/graphs/{name}.json")
    if json.loads(path.read_text()).get("valid") is not True:
        raise SystemExit(f"Invalid flow definition: {path}")
asyncio.run(check_registry())
PY
