#!/bin/sh
set -eu
cargo fmt --check
cargo build --locked
dexcli visualize src/flow.rs --schema-version 2.0 --json --out definitions/digitization
