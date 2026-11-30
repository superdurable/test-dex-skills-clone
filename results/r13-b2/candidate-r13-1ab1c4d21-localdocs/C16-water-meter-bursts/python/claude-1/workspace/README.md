# Meter readings with Dex (Python, dex-python-sdk 1.45.17)

- `meters/flow.py` – `MeterReadingsFlow`: one Flow per meter (ID `meter-<id>`). Steps: FirstReading/NextReading -> AddConsumption (reference `meter:seq`) -> LeakCheck -> `force_complete_if_channels_empty` (else NextReading). RPC `submit_reading` publishes to a FIFO channel.
- `meters/controller.py` – `Controller`: `start()` (worker+client), `submit_reading()` (start-or-publish, safe to repeat), `progress()`, `close()`. Demo: `DEX_SERVER_ADDRESS=host:port DEX_TEST_SERVICES_URL=... python -m meters.controller M-1 50`.
- Setup: `python -m venv .venv && .venv/bin/pip install dex-python-sdk httpx`.

Assumptions: progress (received/done/leaks/active) is per run, i.e. per burst; a reading arriving just as a run closes starts a new run whose counters begin again. A resent reading is deduplicated by request ID (`reading:meter:seq`) while it is within the run's recent request IDs/latest start; otherwise the consumption service ignores the repeat and the leak check simply runs again. A failing service call is retried (24 h budget) and blocks that meter's later readings, keeping order.
