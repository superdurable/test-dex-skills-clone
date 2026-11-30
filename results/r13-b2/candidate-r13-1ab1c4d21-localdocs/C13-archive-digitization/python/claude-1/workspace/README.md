# Archive digitization (Dex, Python)

- `digitization/flow.py` – `DigitizationFlow`, one Flow per collection (Flow ID `digitization-<collection>`).
  `BeginDigitization` starts an OCR lane (`OcrBox`) and a color-correction lane (`ColorBox`) in parallel.
  Each lane is one Step execution per box; the done counter is committed with the move to the next box,
  so a restart never reprocesses a finished box. The service `reference` is `<kind>-<collection>-<box>`,
  so any retry is ignored by the service. A 1-minute Timer separates boxes of a lane.
- `controller.py` – `worker`, `start <collection> <boxes>`, `stop <collection>`, `status <collection>`.
  Address: `--address` or `DEX_ADDRESS` (default 127.0.0.1:8801). `DEX_TEST_SERVICES_URL` is read by the worker.
- Setup: `python3 -m venv .venv && .venv/bin/pip install dex-python-sdk`.

## Assumptions
- Stop applies to the whole digitization (both lanes). A lane finishes its current box, then stops, also ending its pause early.
- The 1-minute pause is enforced per collection lane, counted from the end of the previous box. If several
  collections run at once for the same customer, the pause between boxes of different collections is NOT coordinated.
- A lane whose service calls keep failing for 7 days ends as `failed` (reported as stopped early, with the reason).
- Status: per lane `boxes_done`, `state` (running/completed/stopped/failed), `stopped_early`.
