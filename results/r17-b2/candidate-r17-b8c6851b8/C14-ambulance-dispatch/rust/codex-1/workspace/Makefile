.PHONY: check

check:
	cargo fmt --all -- --check
	cargo clippy --locked --all-targets -- -D warnings
	mkdir -p .run/definitions
	dexcli visualize src/flow.rs --json --out .run/definitions/ambulance-dispatch
	cargo build --locked --release
