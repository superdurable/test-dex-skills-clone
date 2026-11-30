# Parking meter treasury sync

Each agreement is one Dex Flow, identified by the agreement ID and started with
a fixed export count. Its first deadline is six hours after Dex starts the
Flow. The scheduling Step uses a durable Timer. It advances the deadline from
the previous deadline and starts the export in a separate branch, so slow
bookings and retries leave the schedule intact. An operator can consume the
next slot and replace the Timer atomically. The replacement deadline is six
hours from the time the Worker accepts the command.

Short scheduling, resolution, and operator handlers share a lock on the
agreement's durable state. The meter and booking calls run in unlocked Steps.
Meter takings are read by export number, as defined in SERVICES.md. The
amount is carried durably into booking and reused on operator retry. Each
booking round has three Dex attempts and uses the same treasury reference for
the agreement and export number, including across operator retry rounds.

Exhausted attempts add an entry with the export number and failure reason to
the agreement's status. Operators can retry or skip each entry independently.
The last slot leaves the agreement open while exports are in progress or
awaiting decisions. Resolving the final outstanding export completes the Flow.

A skipped slot consumes its export number and makes no new meter or ledger
call. The meter service defines which takings belong to subsequent export
numbers. If the Worker is unavailable at a deadline, the schedule catches up
from the stored deadlines when it resumes. An operator command and the timer
are ordered by the agreement lock. If the timer has already advanced the
schedule, the command acts on the following slot.

## Run locally

Use Go 1.24 or later and a compatible running Dex Server. Set
`DEX_TEST_SERVICES_URL` to the provided services base URL before starting the
worker. Set `DEX_ADDRESS` if Dex is listening somewhere other than
`localhost:8801`.

```sh
go mod download
go build -o parking-sync ./cmd/parking-sync
./parking-sync worker
```

In a second terminal with the same Dex address, run the controller commands
as needed.

```sh
./parking-sync start city-meters 360
./parking-sync status city-meters
./parking-sync run-now city-meters
./parking-sync skip-next city-meters
./parking-sync retry city-meters 12
./parking-sync skip-failed city-meters 17
```

The status JSON reports booked and skipped slots in `done`, counts active
exports in `in_progress`, and lists unresolved failures in
`waiting_for_decision`, with the ledger reference and failure reason for each.
The Worker serves status for retained completed runs as well.

Starting again with the same agreement ID and export count returns the
existing run while Dex retains it. Use a unique agreement ID for each new
agreement. For a retry of the same operator command after a lost response, pass
the same `--request-id` before the command on both calls. For example,
`./parking-sync --request-id council-2026-11-29 run-now city-meters`.

A transport failure can leave the ledger outcome unknown. Retrying uses the
same reference, so a previously accepted booking is returned without another
ledger entry. Skipping records the operator's decision to stop trying the
export.

## Verify the source

```sh
go test ./...
go vet ./...
dexcli visualize agreement/flow.go --json --lint app
```
