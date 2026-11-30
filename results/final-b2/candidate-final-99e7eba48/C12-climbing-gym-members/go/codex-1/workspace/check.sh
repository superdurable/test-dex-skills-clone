#!/bin/sh
set -eu
if [ -n "$(gofmt -l gym cmd)" ]; then gofmt -l gym cmd; exit 1; fi
dexcli visualize gym/flow.go --schema-version 2.0 --json --out definitions/gym
python3 -c 'import json; assert json.load(open("definitions/gym.json"))["valid"]'
go build ./...
