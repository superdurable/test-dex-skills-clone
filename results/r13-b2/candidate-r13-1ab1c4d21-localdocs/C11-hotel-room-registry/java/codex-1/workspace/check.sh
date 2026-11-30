#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p target/flow-definitions
dexcli visualize src/main/java/hotel/RoomFlow.java --json --out target/flow-definitions/RoomFlow
jq -e '.valid == true' target/flow-definitions/RoomFlow.json >/dev/null
mvn -B package
