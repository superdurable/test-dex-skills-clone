# Regional budget revision

One `BudgetRoundFlow` owns one round. The start Step fans out one approval check per department. A durable Channel contains exactly one revision token; after approval, each branch waits for the token, then opens, computes and saves in separate Steps. The success, obsolete and exhausted-retry paths atomically publish one outcome and return the token. A final Step waits for one outcome per department and stores a report. The balance is an integer in the caller's chosen smallest currency unit; this demonstration models the spreadsheet's last saved balance as a Dex Attribute. The report records Unix milliseconds from token acquisition to the terminal outcome; a failed handoff has a zero-length interval. Order is intentionally unspecified.

There are no human approval Actions in this process: approval is a fixed-result function. The controller performs the user-facing actions: start a round, wait for completion and read the retained report. Finance can read its JSON output. Dex Web can inspect the report in the Run's Display. There is no custom UI, database, or Connector. Departments must be unique and nonempty; the controller caps a round at 100 adjustments. Empty rounds produce an empty report.

The fake approval always passes. `failOpen` and `failSave` cause both attempts at their respective stage to fail; `obsolete` causes compute to withdraw without saving. Stages use separate retry boundaries, with two attempts and one-second initial backoff. The compute output is carried into the save Step, so retrying save does not recompute. Values and results are fixed; no external services are called. The approval and compute method limits allow 12 hours and one hour respectively, with matching heartbeat limits for the fixed stubs.

## Run locally

Requires Go 1.24+, dexcli, and the matching local Dex Server. In one terminal:

```sh
make check
dexcli dev -open=false -connectors-mcp=false -flow-rendering-dir definitions
```

In another terminal, choose a unique round ID:

```sh
go run ./cmd/round -id quarter-2026-q4 -input example.json
```

Use `-address` if the server is not at `localhost:8801`. The controller runs a pull Worker, starts the Flow, waits for it, and prints the stored report. It uses a hash of the complete normalized input as request ID and disallows Flow ID reuse; repeat the same input and ID for an idempotent retry. A different input with the same ID conflicts. The server and Worker must remain available to make progress; the Flow state survives Worker restart. `make check` builds and validates the FDG definition.

This is a local fake integration. Replacing it with real services requires bounded calls that honor cancellation, stable idempotency keys and reconciliation of uncertain writes, especially a save whose result is unknown. Ensure the real spreadsheet enforces exclusivity/fencing across retries or late canceled calls, and use heartbeats for long operations. Authentication, authorization, a production Worker deployment, and real service credentials are outside this demonstration.
