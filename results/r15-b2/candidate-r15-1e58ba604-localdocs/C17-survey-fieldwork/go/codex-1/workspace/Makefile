.PHONY: check graphs build

check: graphs
	test -z "$$(gofmt -l cmd internal)"
	go vet ./...
	go test ./...
	$(MAKE) build

graphs:
	mkdir -p .run/graphs
	dexcli visualize internal/process/study.go --flow StudyFlow --lint app --json --out .run/graphs/StudyFlow
	dexcli visualize internal/process/fieldwork.go --flow FieldworkFlow --lint app --json --out .run/graphs/FieldworkFlow
	jq -e '.valid == true' .run/graphs/StudyFlow.json .run/graphs/FieldworkFlow.json

build:
	mkdir -p .run
	go build -o .run/surveys ./cmd/surveys
