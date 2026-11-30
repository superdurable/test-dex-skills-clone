# Archive digitization (Dex, Python)

One Flow per collection (`digitization-<collection_id>`), two parallel tracks (OCR, color correction), joined at the end.

- `archive/flow.py` – the process. Each track handles one box per Execute and commits `boxes_done` with the decision, so a restart resumes at the first unrecorded box. A 1-minute Timer separates boxes (none after the last). Stop sets a per-kind flag (and wakes the pause); the box in flight finishes, no other starts.
- `archive/services.py` – fixed-result stand-ins for the OCR and color services.
- `archive/controller.py` – `start_digitization`, `stop_digitization(kinds=())`, `get_status` (boxes done, state, stopped early per kind), `wait_until_finished`.
- `main.py` – demo. `tests/` – integration tests.

Run: `dexcli dev --open=false --dex-port 18801 --web-port 18802` then `uv run python main.py 127.0.0.1:18801` and `uv run pytest tests`.
