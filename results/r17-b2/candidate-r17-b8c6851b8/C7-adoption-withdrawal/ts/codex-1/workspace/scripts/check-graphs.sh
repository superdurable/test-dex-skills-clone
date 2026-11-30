#!/bin/sh
set -eu

graph_dir=.dex-local/graphs
mkdir -p "$graph_dir"
for flow in adoption home-visit; do
  dexcli visualize "src/$flow.ts" --typescript-compiler "$PWD/node_modules/typescript" \
    --lint app --json --out "$graph_dir/$flow"
done
