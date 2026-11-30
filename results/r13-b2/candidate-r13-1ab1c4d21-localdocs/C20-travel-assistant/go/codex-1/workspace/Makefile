.PHONY: build check

build:
	go build -o travel-assistant ./cmd/travel-assistant

check:
	@test -z "$$(gofmt -l cmd travel)"
	go test ./...
	go vet ./...
	@mkdir -p .local/definitions
	dexcli visualize travel/flow.go --json --out .local/definitions/TravelConversation
	@jq -e '.valid == true' .local/definitions/TravelConversation.json >/dev/null
	$(MAKE) build
