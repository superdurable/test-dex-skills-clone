#!/bin/sh
set -eu
cd "$(dirname "$0")"

unformatted=$(gofmt -l cmd controller meter)
if [ -n "$unformatted" ]; then
    printf 'Run gofmt on:\n%s\n' "$unformatted" >&2
    exit 1
fi
go vet ./...
go test ./...
go build ./...
graph=$(dexcli visualize meter/flow.go --language go --flow MeterReadingsFlow --lint app --json --out -)
printf '%s\n' "$graph" | jq -e '.valid == true' >/dev/null
