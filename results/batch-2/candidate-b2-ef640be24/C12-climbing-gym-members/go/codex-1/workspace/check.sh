#!/bin/sh
set -eu
test -z "$(gofmt -l gym.go main.go)"
mkdir -p definitions
dexcli visualize gym.go --schema-version 2.0 --json --out definitions/gym
go build ./...
