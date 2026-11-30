#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p target/flows
for flow in MarkingSessionFlow GradingJobFlow; do
    dexcli visualize "src/main/java/examboards/$flow.java" --language java --lint app \
        --json --out "target/flows/$flow"
    jq -e '.valid == true' "target/flows/$flow.json" >/dev/null
done
mvn -B package "$@"
