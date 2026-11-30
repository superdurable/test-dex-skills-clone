#!/bin/sh
set -eu
cd "$(dirname "$0")"

cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked

mkdir -p .local/definitions
for flow in account submission translation; do
    dexcli visualize "src/$flow.rs" --json --out ".local/definitions/$flow"
done
