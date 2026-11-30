# Regional budget revision round

A Go Dex Flow handles one round. It fans out approval checks, and each approved branch waits for a single durable token before opening its draft. The branch keeps that token across open, compute and save; success, withdrawal and retry exhaustion all publish a result and return it. A final Step waits for one result per adjustment, saves the report as a Flow Attribute and completes. Each stage has its own retry policy, so a save retry does not rerun compute. The report is also available in Dex Web's Display view.

## Run locally

Requirements: Go and a compatible Dex CLI/server. This project uses sdk-go v1.45.16 and blob-cache-go v0.1.2; it was exercised with dexcli v1.48.0 and server-zd v0.1.37.

```sh
./check.sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal:
go run . -id quarterly-2026-q4
```

The controller starts a Worker, waits for registration, starts the round, waits for completion, and reads its report and balance from Dex. There are no human approval Actions: department approvals are simulated service calls, and starting the round is the only user operation. Use a new ID for each distinct round. Repeating an ID is an idempotent retry of the same request; do not reuse it with different input. The controller prints the Flow and run IDs and the JSON report. Dex Web is normally at http://127.0.0.1:8802; use the actual address printed by `dexcli dev`.

To supply a round, pass `-input round.json` and optionally `-server host:port`:

```json
{
  "initialBalance": 1000,
  "adjustments": [
    {"department": "Sales", "amount": 100},
    {"department": "Operations", "amount": 25, "failOpen": true},
    {"department": "Marketing", "amount": 10, "obsolete": true},
    {"department": "IT", "amount": 15, "failSave": true}
  ]
}
```

Amounts are signed integer units (for example cents). Each department name must be nonempty and unique within a round. Empty rounds complete with an empty report. The fake approval always passes. The three fake spreadsheet flags are persistent: an open or save failure fails both attempts; obsolete withdraws during computation. Each saved amount is added to the balance most recently saved. No real services are called.

Timestamps are Unix milliseconds observed when a branch acquires the revision token and when its outcome is recorded. An approval check that cannot complete after retries has zero timestamps because application never started. The token handoff itself does not work on the spreadsheet. The report is in completion order, which may vary. The model assumes one round owns its budget balance; coordinating separate overlapping rounds against a single real spreadsheet requires an external cross-round lock or an owner Flow. The fixed functions are simulations: a real spreadsheet integration needs idempotent operations, bounded calls, and reconciliation of uncertain saves before use in production. The Worker has 32 concurrent task slots, so capacity limits how many long checks can actually run simultaneously.
