#!/bin/sh
set -eu
gofmt -d flow.go main.go | awk 'length { print; bad=1 } END { exit bad }'
go test ./...
mkdir -p definitions
dexcli visualize flow.go --flow StudyFlow --schema-version 2.0 --json --out definitions/study
dexcli visualize flow.go --flow FieldworkFlow --schema-version 2.0 --json --out definitions/fieldwork
jq -e '.valid == true' definitions/study.json definitions/fieldwork.json >/dev/null
go build -o /tmp/survey-dex-check .
