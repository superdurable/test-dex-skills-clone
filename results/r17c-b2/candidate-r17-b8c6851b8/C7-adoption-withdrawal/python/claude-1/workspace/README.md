# Adoption applications on Dex (Python)

- `adoption/home_visit.py` – `HomeVisitFlow` (Flow ID = visit number): books the visit at the visit
  service (reference = `<visit number>:<run id>`), polls its status, ends with pass / fail / cancelled.
  Started by applications and by partner shelters through `start_home_visit`, which sets the
  21-day Flow timeout (Handler policy: cancels the booking at the service, result `timed_out`).
- `adoption/application.py` – `AdoptionApplicationFlow` (Flow ID = application number); RPCs `decide`, `withdraw`.
- `adoption/app.py` – Worker + Client composition (`python -m adoption.app`; `DEX_SERVER_ADDRESS`, `DEX_TEST_SERVICES_URL`).
- `adoption/controller.py` – `AdoptionController` (start, decide, withdraw, state, visit start/read/stop) and a small CLI.
- `tests/` – real-server tests (own `dexcli dev` on free ports, stopped by PID).

Install: `pip install -e .` (add `[test]` for tests).

## Assumptions
- Visit number = `HV-<application number>`; the application records it at start.
- All status changes happen under one lock, so a withdrawal that commits first wins over a visit result or decision.
- Withdrawal during the visit records `stopped_visit_number`, stops the visit job (by run ID) and cancels at the service.
  A withdrawal after the visit passed (before the decision) stops nothing, so no stopped visit number is set.
- Application learns the visit result by polling the visit run's status (every `ADOPTION_POLL_SECONDS`, default 30s).
  A visit that ends cancelled, timed out, lost or stopped declines the application.
- Actions on a closed application (decided/withdrawn) return `accepted=False` and change nothing.
- The application Flow has no timeout (a counselor may take any time).
- The pass/fail of a visit is decided by the service; use the `visit_fails` fault to force a failure.
