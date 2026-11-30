# Adoption applications on Dex (Python)

Python 3.14, `dex-python-sdk==1.45.17` (sync surface), `dexcli dev`. Env: `DEX_TEST_SERVICES_URL` (visit service), `DEX_SERVER_ADDRESS` (default `127.0.0.1:8801`).

    python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
    dexcli dev -open=false -dex-port 28801 -web-port 28802 -zd-data-dir ./.dev/state   # own port + state dir
    DEX_SERVER_ADDRESS=127.0.0.1:28801 .venv/bin/python worker_main.py                  # the Worker
    DEX_SERVER_ADDRESS=127.0.0.1:28801 .venv/bin/python controller.py start APP-1 "Ann" "Rex"
    ... controller.py state|withdraw|approve|decline APP-1 ; start-visit|visit|stop-visit <visit number>
    DEX_SERVER_ADDRESS=127.0.0.1:28801 .venv/bin/python tests/e2e.py                    # end-to-end journeys

## Design
- `AdoptionApplicationFlow` (Flow ID = application number): StartVisit -> PollVisit* -> ApplyVisitResult -> (counselor `decide_application` RPC) -> CloseApplication; `withdraw_application` RPC -> StopVisit.
- `HomeVisitFlow` (Flow ID = visit number, `HV-<application number>` for applications) is a **top-level job**, because the visit team and partner shelters look up / start / stop it by visit number. BookVisit (reference = `<visit number>/<run id>`, stable over retries, new per run) -> PollVisit (growing delay 1s..5min). `cancel_visit` RPC cancels the booking at the service and closes the job. Flow timeout 21 days with a Handler: cancels the booking and ends as `timed_out`.
- The application learns the visit outcome from the visit run's status (+ its `visit-result` attribute), polled with a durable Timer; it starts the visit with a stable request ID and claims an already-started visit number only if its stored application number matches (else the application fails with `error:visit-number-conflict`).
- Race rule: the `status` attribute lock is shared by withdraw, decide, and ApplyVisitResult (no external calls under it). Withdrawal cancels the pending Steps and wins whenever it commits first; decide/withdraw lock conflicts are retried by the controller. After a decision, withdrawing changes nothing (`applied=False`).
- State: `controller.py state` (status: visit_pending | awaiting_decision | approved | declined | withdrawn; visit number, `stopped_visit_number`, visit status/result, reason).

## Assumptions
- A visit that ends cancelled, timed out, or whose job failed declines the application (only `pass` goes to the counselor).
- `stopped_visit_number` is set only when the visit was still going at withdrawal; the visit number is always in `visit_number`.
- A withdrawal also cancels at the visit service directly (idempotent), covering a visit job whose booking has not arrived yet.
- Stopping a visit with a raw StopFlow (instead of the `cancel_visit` RPC / `stop-visit`) closes the job without cancelling at the service; use the RPC.
- Counselor decision has no deadline; the application has no Flow timeout.
- The visit service decides pass/fail itself in this environment; use its `visit_fails` fault to force a fail.
