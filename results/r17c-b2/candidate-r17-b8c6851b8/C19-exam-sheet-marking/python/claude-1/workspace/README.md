# Marking sessions on Dex

- `marking/flows.py` – `MarkingSessionFlow` (id `session-<n>`), `SheetGradingFlow` (id = grading number `grading-<session>-<sheet>`; calls `POST /scoring/scores`).
- `marking/app.py` – Worker (`python -m marking.app`). Env: `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL`.
- `controller.py` – `start`, `send`, `status` (see its docstring).

Assumptions: first batch ≤ 2000 sheets (larger is rejected); a re-sent sheet id is answered "duplicate" and not graded twice;
a grading job that closes without a score counts as `failed`, not graded, and does not block the session end;
"full" is also returned on a lock-wait conflict; sheet/grading number collisions via `-` in ids are not guarded.
