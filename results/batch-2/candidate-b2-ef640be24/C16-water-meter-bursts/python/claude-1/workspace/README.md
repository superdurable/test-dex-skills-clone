# Meter readings with Dex

- `meter_readings/flow.py` – `MeterReadingsFlow` (Flow ID `meter-<id>`): one run per burst.
- `meter_readings/services.py` – the two external services as fixed-result stubs.
- `controller.py` – Worker + Client, `submit_reading`, `get_progress`, `retry_blocked`, `skip_blocked`, demo.
- `fdg/meter-readings.json` – Dex Web graph (`dexcli visualize meter_readings/flow.py --schema-version 2.0 --json --out fdg/meter-readings`).

Run: `uv venv && uv pip install -e .`, `dexcli dev -flow-rendering-dir fdg`, then
`.venv/bin/python controller.py --server <Dex Server address>`.

Design: readings go through an RPC into a FIFO Channel with one consumer Step, which keeps per-meter order.
The Step ends with `force_complete_if_channels_empty`, so a drained meter's run closes and nothing stays open;
a reading that races the close gets a new run (`ALLOW_IF_NOT_RUNNING`). Repeats are skipped within a run
(last 1000 sequence numbers); across runs the consumption service's reference dedupe applies.
Progress (`readings-done`, pending, status) is in Dex Web and `get_progress`. After 5 failed attempts a reading
blocks its meter until an operator uses the Retry/Skip Actions (permission `meter.operate`).
