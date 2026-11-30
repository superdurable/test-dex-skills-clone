# Survey fieldwork on Dex (Python, dex-python-sdk 1.45.17)

- `survey/fieldwork_flow.py` – `FieldworkFlow`: fieldwork on one panel. Flow ID = fieldwork number. Polls the (fake) panel service, records a `FieldworkOutcome`, reports to the owning study. Always started through `start_fieldwork` (30-day Flow timeout, stable request ID).
- `survey/study_flow.py` – `StudyFlow`: validates (kind, 2..500 unique panels), starts fieldwork per panel, collects reports (Channel + daily reconcile), closes by kind (full: all ended; quick: ceil(n/2) ended, then stops the rest), stores `StudyReport`.
- `survey/app.py` – `SurveyApp`, the minimal controller (start study, read progress/report, direct fieldwork start/read/stop/retry).
- `survey/services.py` – fixed-result panel service ("fail" in panel id errors, "slow" never finishes, others return 120).
- `demo.py` – drives every action. Run: `dexcli dev -open=false -dex-port 8811 -web-port 8812`, then `PYTHONPATH=. .venv/bin/python demo.py 127.0.0.1:8811`.
