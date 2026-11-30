#!/bin/sh
set -eu
mkdir -p definitions
dexcli visualize claim/flow.go --schema-version 2.0 --json --out definitions/expense-claim
go build ./...
