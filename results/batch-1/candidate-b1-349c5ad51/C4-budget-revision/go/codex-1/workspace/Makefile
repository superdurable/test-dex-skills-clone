.PHONY: check
check:
	gofmt -w budget/flow.go cmd/round/main.go
	go build ./...
	mkdir -p definitions
	dexcli visualize budget/flow.go --schema-version 2.0 --json --out definitions/budget
