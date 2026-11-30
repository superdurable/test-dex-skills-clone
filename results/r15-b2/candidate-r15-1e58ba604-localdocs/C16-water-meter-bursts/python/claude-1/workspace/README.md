# Meter readings with Dex (Python)

- `meter_flow.py` – `MeterReadingsFlow`: Flow ID = meter ID; one short run per burst.
  Steps: `AddConsumption` (consumption service, reference `meter:sequence`) → `CheckLeak`
  (leak service, then counts the reading as done) → `force_complete_if_channels_empty` or
  `TakeNextReading` (waits on the `readings` Channel). Readings are handled in arrival order.
- `controller.py` – `MeterController`: `start()` (Worker), `submit_reading()` (the user action),
  `progress()` (operator read of handled/leak counts), `is_idle()`. `python controller.py` runs a demo.
- Run: `dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir .dex-state`, then
  `DEX_TEST_SERVICES_URL=... .venv/bin/python controller.py` (`DEX_SERVER_ADDRESS` overrides localhost:18801).

Assumptions: Dex SDK `dex-python-sdk` 1.45.17. Progress counts are per run (per burst); a new
burst starts at 0. Resends of a reading are deduplicated by request ID while that run is the meter's
latest; a resend arriving after a later run began is re-handled (the consumption service ignores it;
the leak check repeats and the burst count includes it). Pending queue limit is 1000 per meter.
After a run closes nothing stays running for the meter.
