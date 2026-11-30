#!/bin/sh
set -eu

cd "$(dirname "$0")"
mkdir -p .local/definitions
for flow in account translation; do
    dexcli visualize "src/$flow.rs" --json --lint app --out ".local/definitions/$flow"
    jq -e '.valid == true' ".local/definitions/$flow.json" >/dev/null
done
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked
