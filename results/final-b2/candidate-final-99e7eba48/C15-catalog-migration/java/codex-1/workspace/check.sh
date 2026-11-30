#!/bin/sh
set -eu
dexcli visualize src/main/java/library/MigrationFlow.java --schema-version 2.0 --json --out definitions/migration
python3 -c 'import json; assert json.load(open("definitions/migration.json"))["valid"]'
mvn compile
