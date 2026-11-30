.PHONY: check

check:
	cargo fmt --check
	cargo clippy --locked -- -D warnings
	cargo build --locked --release
	mkdir -p .dex-local/definitions
	dexcli visualize src/flow.rs --json --out .dex-local/definitions/PhotoPrintOrder
	jq -e '.valid == true' .dex-local/definitions/PhotoPrintOrder.json
