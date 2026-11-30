#!/bin/sh
set -eu
cargo fmt --check
mkdir -p definitions
dexcli visualize src/flow.rs --schema-version 2.0 --json --out definitions/prescription
/usr/bin/python3 -c 'import json; assert json.load(open("definitions/prescription.json"))["valid"]'
cargo build --locked
