#!/bin/sh
set -eu
mkdir -p definitions
dexcli visualize src/main/java/warehouse/TransferFlow.java --schema-version 2.0 --json --out definitions/transfer
mvn -q package
