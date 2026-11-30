# Parking meter agreement

A Go Dex Flow and command-line controller. The agreement owns the schedule, booking branches, progress, and individual recovery decisions. Dex Server persists waits and state. The ledger reference is the agreement Flow ID plus export number and is reused across automatic and operator retries. `done` counts booked and skipped exports; `scheduled` counts export slots consumed. `failed` entries include the latest failure reason, and `decision-pending` means a decision was accepted but has not yet been applied.

## Run locally

Install Go and a compatible Dex CLI, then start a local server in one terminal:

```
dexcli dev --open=false --connectors-mcp=false
```

In another terminal, run the worker:

```
go run . worker
```

In a third terminal, use an agreement ID that has not been used before:

```
go run . start agreement-1 3
go run . now agreement-1
go run . skip agreement-1
go run . state agreement-1
go run . retry agreement-1 2
go run . skip-failed agreement-1 2
```

Commands are asynchronous: read state again after a command to see its result. Set `DEX_ADDRESS` to override `127.0.0.1:8801`. The same start ID must always be used with the same count. IDs cannot be reused for a new agreement. The count is limited to 1–10,000 to bound the stored record. Build with `go build ./...`; inspect the graph with `dexcli visualize agreement.go --schema-version 2.0 --json --out .fdg`.

## Assumptions and limitations

The meter and ledger are fixed examples: takings return 10,000 cents per export, and the ledger always rejects export 2 and accepts other exports. Thus retrying export 2 demonstrates another failure; it cannot demonstrate a successful repair without changing the stub. The stub does not implement a ledger or actual meter interval aggregation. A real implementation must snapshot disjoint meter intervals durably, carry takings across skipped slots, and use a ledger that enforces the provided reference even after an ambiguous timeout. No external service is called.

The next six-hour timer is registered when the next scheduling Step begins, not at the precise instant of the previous timer or command. Worker or server delays therefore introduce drift, including for the first timer. Commands are queued and processed in order; multiple queued commands may consume consecutive slots, and acceptance of a command near the final slot does not guarantee it will be consumed. These limitations mean this example does not enforce an exact wall-clock six-hour cadence or immediate action under backlog. It should not be used as a production treasury integration without addressing those semantics.

The example exposes commands without an authentication layer and uses one bounded Attribute for all exports; it is intended for a local controller. State is retained by Dex after completion subject to server retention settings. The worker must be running for work and RPCs to execute.
