# Survey fieldwork on Dex (Python, dex-python-sdk 1.45.17)

- `fieldwork_app/fieldwork.py` – `FieldworkFlow`: one fieldwork, Flow ID = fieldwork number. Starts the panel
  fieldwork (reference = `<fieldwork number>:<run id>`), polls its status, `stop_fieldwork` RPC, reports to the owning
  study, 30-day Flow timeout (Handler policy: stops the panel fieldwork, ends with its status).
- `fieldwork_app/study.py` – `StudyFlow` (Flow ID `STUDY-<number>`): starts/claims every panel's fieldwork, collects
  reports + reconciles by job status, closes (full: all ended; quick: ceil(n/2) ended, then stops the rest), writes `REPORT`.
- `worker_main.py` – the Worker process. `controller.py` – CLI/library controller (all user actions + reads).
- `tests/test_e2e.py` – end-to-end tests against real dexcli dev + provided panel service.

Run: `dexcli dev` (own ports), `DEX_SERVER_ADDRESS=host:port python worker_main.py`, then
`python controller.py start-study S1 Q1 quick a b c d` / `get-study S1` / `study-report S1` / `start-fieldwork`,
`retry-fieldwork`, `stop-fieldwork`, `get-fieldwork`. Env: `DEX_TEST_SERVICES_URL`, `FIELDWORK_POLL_SECONDS` (10),
`STUDY_RECONCILE_SECONDS` (30).

Assumptions: fieldwork number = `FW-<study>-<panel>`; a directly started fieldwork with the same number and the same
panel/questionnaire is claimed by a study, otherwise that panel is recorded failed ("number in use"); "ended" includes
failed and stopped; quick studies close after the stops are confirmed; the report's `panels` are fieldwork that ended on
its own, `stopped_fieldwork_numbers` those the study stopped; stopping unknown/ended fieldwork reports "not running";
a fieldwork restarted by someone else while a study tracks it is recorded as outcome `unknown`; polling intervals
trade latency against panel-service load (500 panels).
