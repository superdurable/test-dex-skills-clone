# Adoption applications on Dex (Python)

Install: `python -m venv .venv && .venv/bin/pip install .` (SDK `dex-python-sdk==1.45.17` and `httpx` are declared in `pyproject.toml`).

Run: set `DEX_SERVER_ADDRESS` (Dex host:port, default `127.0.0.1:8801`) and `DEX_TEST_SERVICES_URL`, then
`python -m adoption.controller worker` (keep running) and use the controller commands listed in `adoption/controller.py`
(`submit`, `state`, `approve`, `decline`, `withdraw`, `visit-start`, `visit-state`, `visit-stop`).

## Design
- `HomeVisitFlow` (Flow ID = visit number) is its own job: books with reference `book:<visit>:<run>`, polls with growing
  intervals (1 s up to 10 min), supports `stop_visit` RPC (cancels at the service, so no visitor is sent) and ends by
  itself after 21 days (Flow timeout with handler, plus an in-flow deadline for starters that omit the timeout). Use
  `visit_start_options()` when starting it directly. A closed visit number can be started again (new run, new reference).
- `AdoptionApplicationFlow` (Flow ID = application number) starts visit `visit-<application number>` as a top-level
  child (claims an already running one only if it carries this application's number), waits for its report (with a
  10-minute reconcile of the claimed run's status), then waits for the counselor.
- `STATUS` (visit_pending, awaiting_decision, approved, declined, withdrawn) is guarded by one lock. Visit results and
  counselor decisions become final only in a locked Execute; the withdrawal RPC takes the same lock, so a withdrawal
  admitted before that point wins. Withdrawal after approved/declined changes nothing.
- On withdrawal the flow stops the visit job via its RPC and records `stopped_visit_number`.

## Assumptions
- A visit that ends cancelled/timed out/without result (e.g. stopped by the visit team) declines the application.
- A counselor decision is acknowledged as queued; it is final when the flow applies it (read `state`). A withdrawal
  arriving before that wins. `withdraw` retries briefly on lock conflicts.
- `stopped_visit_number` is recorded for every withdrawal after the visit was started, even if the visit had already ended.
- The 21-day handler path was tested with a shortened timeout, not 21 real days.
