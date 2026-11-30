# Parking meter -> treasury ledger sync (Dex, Python)

- `meter_sync/flow.py` – the Flow (`ParkingTreasurySyncFlow`), Steps, RPCs.
- `meter_sync/services.py` – fixed-result stand-ins for the parking system and the treasury ledger
  (`DEMO_LEDGER_REJECT="3,7"` makes the ledger reject those exports).
- `meter_sync/app.py` – Registry, Worker, Client wiring (`DEX_SERVER_ADDRESS`, default `127.0.0.1:8801`).
- `controller.py` – `Controller` class (start, export_now, skip_next_export, retry_failed_export,
  skip_failed_export, status) plus a small CLI.
- `scenario_check.py` – end-to-end run against `dexcli dev` (uses real durations; operator commands drive it).

Setup: `pip install -r requirements.txt`; `dexcli dev`; `python scenario_check.py`.
FDG check: `dexcli visualize meter_sync/flow.py --schema-version 2.0 --json --out out/sync` (valid, no diagnostics).

## Design
Chain of `AwaitExportSlot` Steps; each races a 6h Timer with the operator command Channel and, in one
decision, starts `ExportTakings` (parallel branch) and the next slot, so a 2h export never shifts the rhythm.
A command ends the wait early; the next slot then starts a fresh 6h Timer (rhythm restarts). Export-now and
skip-next each count as that slot. Booking uses reference `<flow id>:export:<n>`, so retries are idempotent.
After 3 attempts the failure route records the reason and waits on a per-export Channel key for retry/skip.
The Flow completes when booked + skipped == total.

## Assumptions
- A skipped export (operator or tick) books nothing; takings are not re-assigned by this process.
  "Since the previous export" is resolved by the parking system per export number (fixed stub).
- At most one operator command can be queued; commands after the last slot has started are rejected.
- A failed export's decision is accepted once; a retry that fails again returns to waiting for a new decision.
- No Summary/Display/Action FDG views were added; operators use the controller status
  (`exports_done`, `failed_awaiting_decision`) or Dex Web's generic views.
- The 6h rhythm counts from each slot's wait commit, so drift is limited to commit latency.
