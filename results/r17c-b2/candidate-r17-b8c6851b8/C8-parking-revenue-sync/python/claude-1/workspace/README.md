# Parking takings -> treasury ledger sync (Dex, Python)

Install: `pip install .` (declares `dex-python-sdk==1.45.18`, `httpx`).
Env: `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL`.

- Worker: `python -m parking_sync.worker`
- Controller: `python -m parking_sync.controller start|now|skip-next|retry|skip|status ...`
  (also importable: `parking_sync.controller.Controller`).
  Flow ID = agreement ID. `start AGREEMENT TOTAL [INTERVAL_SECONDS=21600]`.

Design: `Schedule` Step races a 6h Timer against export-now/skip requests and fans each
due export out to its own `BookExport` branch (reference `<agreement>-export-<n>`, 3 attempts),
so slow exports never shift the rhythm. A failed export goes to its own `AwaitDecision`
(retry/skip per export number). All bookkeeping is one locked Attribute `sync-state`.
The Flow completes after the last export once nothing is in flight or failed.

Assumptions: skipped exports (operator skip-next or skipped failures) count as done and their
takings are not booked later; an "export now/skip" request that arrives after the last export
is issued is rejected; the 6h timer restarts from each scheduler step commit, so ms-level drift
is possible. `status` shows done/booked/skipped/in-flight/failed-awaiting-decision.
