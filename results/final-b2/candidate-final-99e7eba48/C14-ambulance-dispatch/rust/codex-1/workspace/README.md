# Ambulance dispatch demo

A Rust Dex Flow and command-line controller. The only user operations are starting an incident and reading it; station and provider responses are automatic. All provider functions are fixed, local stand-ins. No real emergency services are contacted. Dex SDK 1.45.8 is pinned in Cargo.toml and Cargo.lock; the local run used dexcli 1.48.0 and server-zd 0.1.37.

## Run

Start a local stack in one terminal:

```sh
mkdir -p definitions
dexcli visualize src/flow.rs --schema-version 2.0 --json --out definitions/dispatch
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal:

```sh
cargo run -- start incident-123 '100 Main Street'
cargo run -- read incident-123
```

Set `DEX_SERVER` if the server chose another address. The start command hosts a Worker, waits up to 60 seconds, and prints the retained state. If it times out, the Flow remains in Dex but requires a running Worker to make further progress. This short-lived controller is intended for the immediate fixed responses, not a production worker deployment.

## Design and assumptions

One incident number identifies one Flow, with a stable request ID and disallowed ID reuse. Incident numbers must be unique and a repeated start must use the same address. There is no authentication or UI in this local demo. The dispatcher supplies the incident number and free-text address. Fixed geocoding answers all resolve to Seattle; the fixed station list stands in for a nearest-station calculation, and each station returns a unique fixed crew and ETA. No connectors or credentials are needed.

The Flow starts three provider Steps and consumes their results in arrival order. A provider exhausting three retries contributes a failed result; all three failing fails the Flow. The first success selects the location and cancels the remaining lookup Steps. Five station Steps publish to a FIFO Channel; the consumer selects two responses and cancels the other Steps. Later results cannot change the selection. The next Step withdraws the other station requests and dispatches each selected crew using a reference derived from incident and station. The state Attribute retains the location, provider, and dispatched crews. Dispatch retries use the same references.

## Adapter limitations

The fixed functions complete immediately: they do not create remote requests, record an actual dispatch, simulate failures or timeouts, or implement a remote deduplication ledger. Thus this demo does **not** prove cancellation of an in-flight billed lookup, withdrawal of a real station request, or exactly-once dispatch. Dex Step cancellation does not itself cancel a remote operation; the subsequent `end_lookup` and `withdraw_station` functions are placeholders, and their scheduling is not instantaneous. A real integration needs stable request IDs, provider-side cancellation/withdrawal that is idempotent and works even if cancellation races request creation, bounded calls, and recovery from uncertain outcomes. The dispatch service must durably deduplicate the supplied reference even after timeouts. These guarantees and failure paths must be verified against the actual services before operational use.

`cargo fmt --check`, `cargo check --locked`, and `dexcli visualize src/flow.rs --schema-version 2.0 --json --out definitions/dispatch` check the source and graph. The fixed services are illustrative and the application is not suitable for live emergency dispatch.
