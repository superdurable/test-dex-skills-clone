#!/bin/sh
set -eu
PATH="$PWD/.venv/bin:$PATH"
export PATH
python -m py_compile purchase_order.py controller.py
mkdir -p .dex-dev
dexcli visualize purchase_order.py --schema-version 2.0 --json --out .dex-dev/definitions
