# Water meter readings

Each active meter has one Dex Flow ID. Its first reading is the start input.
Later readings enter a durable FIFO through the enqueue RPC. One chain of
Steps records consumption, checks for a leak, and commits the completed count.
Dex checks the queue atomically when closing. If an enqueue wins the race, the
same run drains it. If close wins, the controller retries admission on a new
run. Quiet meters have no active Steps, timers, or Flows.

The gateway uses one controller for each meter and calls it in arrival order.
Sequence numbers identify readings, even when the numbers arrive out of order.
Dex owns accepted readings and per-run progress. The provided consumption
service owns the household record. The leak service is treated as a repeatable
check because its contract supplies no idempotency key.

## Run locally

Use Python 3.11 or newer. Install the pinned released SDK and HTTP client.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Point `DEX_ADDRESS` at a running Dex server (the default is
`127.0.0.1:8801`). Set `DEX_TEST_SERVICES_URL` to the provided service base
URL. In one terminal, start the worker and wait for `Meter worker ready`.

```sh
.venv/bin/python controller.py worker
```

Use the same Dex address in another terminal.

```sh
.venv/bin/python controller.py submit M-1001 7 12.5
.venv/bin/python controller.py submit M-1001 8 10.0
.venv/bin/python controller.py progress M-1001
```

`submit` starts a run or enqueues the reading on the current run and prints
a receipt with the Flow ID and run ID. The receipt confirms durable admission.
`progress` returns the run ID, lifecycle status, and number of completed
readings in the current or latest retained run. It returns JSON `null` before
the first admission and after Dex purges the last retained run. The count
starts at zero on each new run.

For a gateway integration, reuse one `MeterController` with a Dex client and
the registered `MeterReadingsFlow` instance. Call `await controller.submit(Reading(...))`
and `await controller.progress(meter_id)`. Route each meter's submissions
to the same controller event loop in arrival order. The controller serializes
overlapping admissions for that meter and releases its in-memory admission
entry when the last caller leaves. Use sequential CLI invocations for a single
meter. Different meters can submit concurrently. If a submission is
unconfirmed, the gateway should retry the same reading before advancing that
meter's delivery.

A stable request ID suppresses gateway replays within the current or latest
retained run, subject to Dex's request history window. A replay outside that
window or after a newer run begins can check for a leak again. The consumption
service deduplicates across runs by the same `meter_id:sequence` reference.
A lost response from the leak service can also repeat the check. The Flow
commits progress once per processed reading and preserves the current reading
and queue during a service outage. Dex retries the failed call and restarts
its retry cycle after a durable delay if the retry window expires.

## Validate the Flow graph

```sh
dexcli visualize meter_flow.py --python .venv/bin/python --json --out -
```
