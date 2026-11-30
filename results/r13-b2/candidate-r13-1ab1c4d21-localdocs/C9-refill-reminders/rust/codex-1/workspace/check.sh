#!/bin/sh
set -eu
cd "$(dirname "$0")"

cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked --release
mkdir -p target/fdg
dexcli visualize src/flow.rs --json --out target/fdg/PrescriptionReminders
python3 -c 'import json, sys; sys.exit(0 if json.load(open(sys.argv[1]))["valid"] is True else 1)' \
    target/fdg/PrescriptionReminders.json
