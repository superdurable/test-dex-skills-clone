#!/bin/sh
set -eu
PATH="$PWD/.venv/bin:$PATH"
export PATH
python -m compileall -q room_flow.py controller.py
dexcli visualize room_flow.py --schema-version 2.0 --json --out definitions/room
python -c 'import json; assert json.load(open("definitions/room.json"))["valid"]'
