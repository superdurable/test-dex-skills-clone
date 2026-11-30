#!/bin/sh
set -eu
PATH="$(pwd)/.venv312/bin:$PATH"
export PATH
python -m compileall -q migration.py controller.py
mkdir -p definitions
dexcli visualize migration.py --schema-version 2.0 --json --out definitions/catalog
python -c 'import json; d=json.load(open("definitions/catalog.json")); assert d["valid"], d.get("diagnostics")'
