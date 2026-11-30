# Regional budget revision round

A Go/Dex example using released `sdk-go v1.45.16`, blob cache v0.1.2, and dexcli v1.48.0. Amounts and balances are signed integers in a unit chosen by the caller. This example has no user actions: approval is an automatic fixed-result service call, and the controller starts the round and reads its final state. The controller's JSON report is the finance-facing output; Dex Web can also display the retained report.

## Run

Start a local Dex server in one terminal:

```sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

In another terminal, run the worker/controller against it:

```sh
go run . -id quarter-2026-q4 -input example.json
```

The controller starts a pull worker, waits for registration, starts the flow, waits for completion, and reads the retained balance and report. Use a unique ID for each round. Repeating the same ID and input attaches to the same run; a changed input with the same ID is rejected. The input can have any number of unique, nonempty departments, including zero. `failOpen` and `failSave` make both attempts fail; `obsolete` withdraws during computation. The approval function always passes. The fake services do not actually wait or contact anything.

Rebuild and validate:

```sh
gofmt -w budget.go main.go
dexcli visualize budget.go --schema-version 2.0 --json --out definitions/budget
go vet ./...
go build ./...
```

## Design and limits

One `BudgetRoundFlow` owns one round. Its start step writes the initial balance, an empty report, and the total, then fans out one approval step per adjustment and starts one queue consumer. Each approval publishes to a durable channel on completion. The sole consumer takes one message and moves through open, compute, and save sequentially, only starting the next consumer after saving, withdrawal, or exhausted retries. The queue therefore remains available during long checks, and no second draft can open during application. Each successful save commits the next balance with its outcome; compute receives the most recently committed balance. No lock spans separate steps; exclusivity follows from the single consumer lineage. The empty input completes immediately.

Open, compute, and save are separate durable steps with two attempts each, a 30-minute attempt and heartbeat timeout, and a recovery step that records failure. Retrying save retains the computed result in the step input. A withdrawn job skips save. The report stores department, outcome, application start and finish timestamps, and the failed stage. Timestamps measure selection from the approved queue through terminal recording, not time spent awaiting approval. The report order is completion order and is deliberately unspecified. The consumer serializes report and balance writes; checks only publish messages. State is retained in Dex Attributes and the queue, with no SubFlows or external store. No UI, connectors, or external credentials are required. The demo has no authorization boundary; a real deployment must restrict access to the server and report.

The fake services are deterministic and side-effect-free. Their fixed successes do not simulate ambiguous network outcomes, long calls, provider rejection, or worker loss. Before replacing them with real services, introduce stable per-round and per-department idempotency keys, provider-side deduplication and reconciliation for uncertain open/save results, cancellation-aware bounded calls, and a safe way to release or invalidate failed drafts. In particular a timed-out remote call can continue after cancellation; the real provider must fence or reconcile it before another draft opens. Approval currently always passes; a real rejection or exhausted approval failure needs an explicit business outcome and recovery path. Monetary overflow and input constraints should be defined for a real budget. The single-round consumer does not coordinate other rounds or writers to the same external sheet; schedule only one round for this shared budget at a time or add a durable cross-round ownership mechanism.
