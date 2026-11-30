#!/bin/sh
# Starts a local Dex Server with `dexcli dev`, runs the real-server tests, stops the server.
set -eu
cd "$(dirname "$0")"
dexcli dev -open=false -connectors-mcp=false >/tmp/dexcli-dev.log 2>&1 &
DEV=$!
trap 'kill $DEV 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do nc -z 127.0.0.1 8801 2>/dev/null && break; sleep 1; done
cargo test --test dispatch_integration -- --ignored --test-threads=1
