#!/bin/sh
set -eu
mkdir -p definitions
dexcli visualize workflow.go --schema-version 2.0 --json --out definitions/expense-claim
test -z "$(gofmt -l .)"
go vet ./...
go build ./...
