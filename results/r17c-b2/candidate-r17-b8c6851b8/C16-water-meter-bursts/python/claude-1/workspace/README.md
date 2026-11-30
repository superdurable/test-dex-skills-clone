# Meter readings on Dex
- `meter_app/flow.py`: `MeterReadingFlow` (one Flow per meter, Flow ID = meter ID).
- `meter_app/controller.py`: `Controller` (start Worker, `submit`, `progress`) + demo.
Run: `pip install .`, set `DEX_TEST_SERVICES_URL`, `python -m meter_app.controller --server host:port`.
