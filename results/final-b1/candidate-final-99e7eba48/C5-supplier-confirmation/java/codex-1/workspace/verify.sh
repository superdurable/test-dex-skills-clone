#!/bin/sh
set -eu
mkdir -p definitions .tmp
dexcli visualize src/main/java/example/PurchaseOrderFlow.java --schema-version 2.0 --json --out definitions/purchase-order
python3 -c 'import json; assert json.load(open("definitions/purchase-order.json"))["valid"]'
MAVEN_OPTS="${MAVEN_OPTS:-} -Djava.io.tmpdir=$(pwd)/.tmp" mvn -Dmaven.repo.local="$(pwd)/.tmp/m2" package
