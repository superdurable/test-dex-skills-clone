# Parking agreement

Python 3.11+ and `dexcli` are required. Install the released SDK from PyPI:

```sh
python3 -m venv .venv
.venv/bin/pip install --index-url https://pypi.org/simple -r requirements.txt
PATH="/opt/homebrew/bin:$PATH" dexcli visualize parking_flow.py --schema-version 2.0 --json --out definitions/parking
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

In another terminal, run `.venv/bin/python controller.py worker`. The worker must stay running. In a third terminal:

```sh
.venv/bin/python controller.py start council-agreement 360
.venv/bin/python controller.py now council-agreement
.venv/bin/python controller.py skip-next council-agreement
.venv/bin/python controller.py state council-agreement
.venv/bin/python controller.py retry council-agreement 1
.venv/bin/python controller.py skip-failed council-agreement 1
```

`now` and `skip-next` enqueue a schedule command; success acknowledges acceptance, not completion. Recovery commands return `false` when the export is not currently awaiting a decision. `state` reads retained state, including after completion. `done` counts booked and skipped exports; failures remain outstanding. Failed-export commands are applied independently by a single result collector. An agreement ID cannot be reused; repeated starts with the same ID and count use the same request identity. Access to the controller and Dex server needs a trusted operator boundary.

One Flow owns the schedule and state. Each schedule wait races a six-hour timer against the operator command. It starts the next wait in parallel with the booking. The booking has three attempts and a failure route; a collector records failures, starts retries, and closes only after all slots have been booked or skipped. The ledger reference is the Flow ID plus the export number and remains unchanged on retry. No connector is needed for the requested fixed-result functions.

This is a demonstration, not a production treasury integration. The fixed meter function returns 10,000 cents for every export and does not actually calculate time-window takings. The fixed ledger function always succeeds and does not persist or enforce deduplication. A real integration must durably establish nonoverlapping collection boundaries and a retry-stable amount, honor the ledger reference, reconcile uncertain outcomes before allowing a skip, and bound/heartbeat slow provider calls. The timer is rearmed when Dex processes a schedule event; worker or server delays can delay rearming. Concurrent or late schedule commands may be accepted and remain queued after the last slot, and recovery command acceptance does not guarantee it wins against a competing decision. These limitations mean strict timing and exactly-once accounting have not been established by this demo.
