# Parking → treasury sync (Dex, Python SDK dex-python-sdk 1.45.17)

- `parking_sync/flow.py` – the Flow (`ParkingSyncAgreementFlow`); Flow ID = agreement ID.
- `worker.py` – runs the Worker. `controller.py` – start / now / skip / retry / skip-failed / status / wait.
- Setup: `python3 -m venv .venv && .venv/bin/pip install dex-python-sdk==1.45.17`;
  `dexcli dev --dex-port 28801 --web-port 28802 --zd-data-dir .runtime/zd`;
  `DEX_SERVER_ADDRESS=127.0.0.1:28801 .venv/bin/python worker.py`; then
  `DEX_SERVER_ADDRESS=... .venv/bin/python controller.py start city-meters 360`.

Design: a Scheduler Step loops on `Timer(6h)` raced with a command Channel; each tick forks the
ExportStep(n) in parallel, so a slow export never shifts the rhythm. "now"/"skip" count as that
export and the next Scheduler starts a fresh 6h Timer. Booking reference `<agreement>:export:<n>`
is stable. ExportStep has 3 attempts; then FailedExport records the reason and waits per export
for a retry/skip RPC. Finalizer counts resolved exports and completes the agreement.

Assumptions: the takings of a skipped export are not booked (not carried to the next export);
the rhythm uses relative 6h Timers (tiny scheduling latency per tick, no drift from slow exports);
commands after the last export is scheduled are refused (`false`).
