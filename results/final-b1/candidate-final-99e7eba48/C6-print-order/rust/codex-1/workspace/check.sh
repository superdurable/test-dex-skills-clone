#!/bin/sh
set -eu
mkdir -p definitions
dexcli visualize src/flow.rs --schema-version 2.0 --json --out definitions/print-order
python3 -c 'import json; assert json.load(open("definitions/print-order.json"))["valid"]'
cargo fmt --check
cargo build --locked
