# Parking takings → treasury ledger sync (Dex, Go)

`flow.go` – `TreasuryExportAgreementFlow`; `cmd/controller` – CLI controller with fixed-result fakes.

Run locally (Dex dev stack needs stdin open):
    tail -f /dev/null | dexcli dev --open=false --connectors-mcp=false --dex-port 8801 &
    go build -o pc ./cmd/controller
    ./pc worker &            # LEDGER_REJECT=2 makes the fake ledger reject export 2
    ./pc start 360 | now | skip | retry N | skip-failed N | state     (AGREEMENT_ID picks the flow ID)

## Design
- Scheduler Step `awaitExportSlot` races Timer(6h) / "now" channel / "skip" channel. Whatever wins counts as that
  export number and a fresh 6h Timer starts. A normal export is forked into its own parallel branch
  (`GoToMany`), so a 2h export never delays the next slot. The last slot ends the scheduler; the Flow
  completes (graceful) only when every open branch, including failed exports waiting for a decision, is finished.
- Export = `sumTakings` (2h limit) → `bookExportInLedger`; each retried 3 times, ledger reference
  `<flowID>/export-<n>` is stable, so retries/operator retries book exactly once.
- Exhausted tries → `recordExportFailure` stores number + reason → `awaitOperatorDecision` waits on a
  per-export ChannelMap queue. `RequestFailedExportRetry/Skip(n)` decide each export separately (accepted once).
- State: `ExportOutcomes` AttributeMap (one record per export); `GetAgreementState` reports done/booked/skipped/running/awaitingDecision.

## Assumptions
- "Done" = booked + skipped (scheduled skips and operator skips of failed exports).
- A skipped scheduled export does not consume takings: the next export sums them (`SinceNumber` = last export that ran).
  Takings of a failed export that the operator skips are not booked.
- A pending "now" and "skip" request apply to consecutive slots, one per slot; requests after the last slot are rejected.
- Tests/demos use real durations; only the "now" action was used for the smoke test (start 3, reject export 2,
  retry after fixing → completed, 3 booked).
