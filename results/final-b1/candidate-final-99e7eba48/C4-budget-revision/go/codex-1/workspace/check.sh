#!/bin/sh
set -eu
mkdir -p definitions
dexcli visualize flow.go --schema-version 2.0 --json --out definitions/budget-round
python3 -c 'import json; assert json.load(open("definitions/budget-round.json"))["valid"]'
test -z "$(gofmt -l flow.go main.go)"
go build -o /dev/null .
