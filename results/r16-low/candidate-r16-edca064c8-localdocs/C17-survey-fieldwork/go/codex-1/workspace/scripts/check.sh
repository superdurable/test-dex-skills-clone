#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
output="${1:-build}"
mkdir -p "$output/definitions"

unformatted=$(gofmt -l cmd internal)
if [ -n "$unformatted" ]; then
    printf 'Format these files with gofmt:\n%s\n' "$unformatted" >&2
    exit 1
fi

go vet ./...
go test ./...
dexcli visualize internal/workflow/study.go --json --out "$output/definitions/StudyFlow"
dexcli visualize internal/workflow/fieldwork.go --json --out "$output/definitions/FieldworkFlow"
dexcli visualize internal/workflow/fieldwork_number.go --json --out "$output/definitions/FieldworkNumberFlow"
go build -o "$output/survey" ./cmd/survey
