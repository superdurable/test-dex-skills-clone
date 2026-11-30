# Budget revision round (Dex, Python, dex-python-sdk 1.45.17)

- `budget_round/flow.py` – the process (one Flow per round). `services.py` – fake approval and spreadsheet services.
- `controller.py` – `RoundController`: `start_round` (the only user action), `get_progress`, `get_report`, `wait_for_report`. `python controller.py [server:port]` runs a demo.
- `tests/test_round.py` – integration test against a real local server: `dexcli dev -dex-port 18801 -web-port 18802 -open=false`, then `pytest`.

Design: approval checks run in parallel (one Step per department). Applying is a critical section guarded by a single token Channel, so only one adjustment sits between "open draft" and "end" at a time. Every failure route releases the token. A Join waits for all departments, then writes the report (`round-report` Attribute and Flow result).
