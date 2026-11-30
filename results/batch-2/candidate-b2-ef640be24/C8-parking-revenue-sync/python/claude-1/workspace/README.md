# Parking treasury sync (Dex, Python)

`ParkingTreasurySyncFlow` (`parking_sync/flow.py`) is one Flow per sync agreement. SDK `dex-python-sdk==1.45.17`, `dexcli` v1.48.0.

## Design
- `StartAgreement` -> `AwaitExportSlot(n)` waits for AnyOf(6h Timer, export-now, skip-next). It then starts export *n* and the wait for *n+1* together (`go_to_many`). Each wait starts at that moment, so a slow export never shifts the rhythm, and an operator trigger restarts it.
- `ExportTakings`: sums the takings and books them with reference `<flowId>:export:<n>`, which stays the same on every retry and operator retry, so the ledger books each export once. It runs up to 3 attempts, 2h each. Exhausted retries go to `RecordExportFailure`, which stores the export, reference and reason in `failed-exports`. `AwaitFailedExportDecision` then waits on its own ChannelMap key, so each failed export gets its own retry or skip. Other exports go on in the meantime.
- `RecordResolution` counts booked and skipped exports under a lock. It completes the Flow when `booked + skipped == total`. A failed export has no resolution until decided, so the Flow ends only after every decision.
- Operator actions are RPCs (also Dex Web Actions): `request_export_now`, `request_skip_next_export`, `retry_failed_export`, `skip_failed_export`.
- Skipped exports leave the takings in the meter system; the next export sums them (`ParkingMeterService` is a fixed stub).

## Run
```
uv venv .venv && uv pip install --python .venv/bin/python -e '.[test]'
dexcli dev --dex-port 8811 --web-port 8812 --open=false      # or the default ports
.venv/bin/python -m pytest tests                              # uses 8811
.venv/bin/python -m parking_sync.worker                       # Worker (default localhost:8801)
.venv/bin/python controller.py start A1 360 | status A1 | export-now A1 | skip-next A1 | retry A1 N | skip-failed A1 N
dexcli visualize parking_sync/flow.py --json --out /tmp/fdg   # valid, no diagnostics
```
`controller.py` (`SyncController`) is the minimal controller: start, the four actions, and `status()` (exports done, next export, failed exports waiting).
`parking_sync/services.py` holds the external stand-ins. They return fixed results and make no network calls.
