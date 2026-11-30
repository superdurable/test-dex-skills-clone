# Collection digitization (Dex, Python, dex-python-sdk 1.45.17)

- `archive/flow.py` – `DigitizationFlow`: one Flow per collection (ID `digitization-<collection>`).
  `StartLanes` forks an OCR lane and a color-correction lane (parallel Steps, never waiting on each other)
  plus `AwaitBothLanes` (Join). Per lane: `Recognize/Correct…` (one box per Execute, state committed with it)
  → `PauseBeforeNext…` (durable 1-minute Timer raced with a stop wake-up) → next box.
- `archive/services.py` – fixed-result fakes for the two external services.
- `archive/controller.py`, `main.py` – start / stop / state controller and a small CLI.
- `tests/` – real-server tests (spawns an isolated `dexcli dev`): `pip install -e '.[test]' && pytest`.

State read by archivists (`get_state`): per kind `boxes_done`, `status` (running/completed/stopped_early/failed), `stopped_early`.
Check the graph: `dexcli visualize archive/flow.py -json -open=false -out -`.

Assumptions: "same customer" pause is enforced per collection (one collection per customer at a time);
stop applies to both kinds; a lane whose service call fails after 3 attempts is marked `failed` and the
other lane continues; no Flow-level deadline; max 2,000 boxes validated at start.
