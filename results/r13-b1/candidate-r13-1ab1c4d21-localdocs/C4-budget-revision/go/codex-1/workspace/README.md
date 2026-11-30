# Regional budget revision

A Dex Flow owns one quarterly round. The Go controller starts it from a JSON
list of adjustments and reads the committed round state and final report.

## Process model

- The start Step initializes a report in input order and starts one approval
  Step per department plus a single spreadsheet consumer. Each approval Step
  publishes its result to a durable Dex Channel.
- The consumer takes one approval result at a time. A passed check enters the
  open, compute, and save Steps. No other branch can open a draft. The consumer
  returns to the queue after success, withdrawal, or exhausted retries.
- Each service stage has its own two-attempt Dex retry policy and failure route.
  Obsolete compute results go straight to withdrawal. The report is a typed
  Dex Attribute and the completed Flow output.
- Apply start is recorded before opening the draft. Apply finish is recorded
  for saved, withdrawn, or failed application work. Both are null for a
  department that never entered the spreadsheet stages.

The quarterly schedule is assumed to allow only one active round for the
shared spreadsheet. Round IDs must be unique to the quarter. The same ID and
same input can be submitted again to recover a lost start reply. A round can
contain up to 254 departments, leaving two slots in a standard 256-slot
Worker for coordination and RPCs.

Spreadsheet failures documented in [SERVICES.md](SERVICES.md) have no applied
effect. The application sends a stable Idempotency-Key for each service Step.
Full recovery from an ambiguous write (for example, a disconnected response
after a save committed) requires the provider to honor that key or offer
reconciliation. The supplied contract specifies neither. It also exposes no
draft cleanup call, so the design assumes failed or obsolete drafts do not
block later departments.

## Run

Build with Go 1.24 or later. From this directory, point both the Worker and the
controller at a Dex Server that supports named task queues.

```sh
go build -o budget ./cmd/budget
export DEX_ADDRESS=127.0.0.1:8801
# DEX_TEST_SERVICES_URL must be set to the supplied services' base URL.
./budget worker
```

Once the Worker reports that it is registered, use the same Dex address in
another terminal. The start command accepts a JSON array from a file or stdin.

```sh
./budget start 2026-Q4 - <<'JSON'
[
  {"department": "Marketing", "amount_usd": 1250.50},
  {"department": "Operations", "amount_usd": -300}
]
JSON
./budget state 2026-Q4
./budget wait 2026-Q4
```

`state` returns the current report without waiting for the round to finish.
Pending departments are either checking approval or queued to apply.
`wait` prints the final JSON report, which can also be redirected to a file.
Use `state` with the same round ID to retrieve the report again while Dex
retains the run.

To check the source and render the optional Flow graph locally:

```sh
go test ./...
go vet ./...
mkdir -p .verification/flow-definitions
dexcli visualize revision/round.go --lint app --json --out .verification/flow-definitions/round
```
