# Survey studies on Dex (Python)

- `survey/fieldwork_flow.py`: `FieldworkFlow`, one job per panel. The Flow ID is the fieldwork number.
  `start_fieldwork()` is the only way to start it and sets the 30-day limit (Flow timeout + handler,
  which records a failed outcome).
- `survey/study_flow.py`: `StudyFlow`, Flow ID = study number. It starts fieldwork on every panel,
  collects "fieldwork ended" messages (RPC -> Channel -> one Step), closes by kind, stops what is
  still running (quick), and stores `STUDY_REPORT`.
- `survey/controller.py`: every user action plus a demo. `survey/services.py`: stubbed panel service.

Run: `dexcli dev`, then `uv run python -m survey.controller <dex-server-address>`.
Graphs: `dexcli visualize survey/study_flow.py --schema-version 2.0 --json --out fdg/study_flow -python .venv/bin/python`.
