# Shelter adoption processes

Two independent Dex Flows own the application and home visit. Start both the server and worker before using the controller:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
dexcli dev -open=false -connectors-mcp=false
.venv/bin/python controller.py worker
```

In another terminal:

```sh
.venv/bin/python controller.py start A-101 Alice Fido V-101 --visit-result pending
.venv/bin/python controller.py state A-101
.venv/bin/python controller.py withdraw A-101
.venv/bin/python controller.py state A-101
```

Use `--visit-result pass` or `fail` for a fixed visit-service result. For a pass, use `approve A-101` or `decline A-101`. A `pending` visit stays pending until stopped or its 21-day timeout; the service function is deliberately a fixed stub. Partners can use `visit-start V-102 --result pending`, `visit-state V-102`, and `visit-stop V-102`. Dex retries failed Step attempts according to its configured retry policy; Dex Web provides operational inspection. `--server` selects a different Dex address.

Application and visit numbers are globally unique Dex Flow IDs; use distinct numbers for all applications and visits, and never reuse them for different requests. Repeating a start with the same number is an idempotent retry of the same request; it must use the same input. Start acceptance and action acceptance are asynchronous: read `state` for the committed outcome. Counselor actions should be sent only after the application is `awaiting_counselor`. A withdrawal wins if both events are ready at the wait, or if it is queued before the final decision commits. After a decision has committed the application is closed. `stopped_visit_number` records the visit number targeted by the withdrawal stop, including when that visit had already ended. A visit that expires or is stopped independently leaves the application in `expired` or `visit_unavailable` respectively, for staff follow-up.

A withdrawal is delivered through the application RPC, rather than by stopping the application Flow, so that the application can stop its independently owned visit. Stopping the application directly bypasses that cleanup. The visit's own 21-day timeout also applies to visits started by partners. State remains available while Dex retains the run. The stub contains no real visitor dispatch: a real visit service must implement cancellation-aware, idempotent operations and honor the visit's stop before dispatch.
