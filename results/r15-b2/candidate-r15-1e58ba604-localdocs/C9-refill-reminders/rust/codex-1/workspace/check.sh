#!/bin/sh
set -eu
cd "$(dirname "$0")"
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
dexcli visualize src/flow.rs --json --out target/flow-definitions/prescription-refill-reminders
