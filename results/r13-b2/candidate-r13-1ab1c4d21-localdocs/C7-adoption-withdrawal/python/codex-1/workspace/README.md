# Shelter adoptions

The controller uses two top-level Dex Flows. Application numbers identify
applications. Visit numbers identify home visits, including jobs started by
partners. An application records the exact home-visit run it started so a
later retry by the visit team cannot substitute a different outcome.

The application starts its visit, waits for its result, then accepts a
counselor's decision if the visit passed. A durable arbitration step gives
withdrawal priority over visit results and counselor decisions. If withdrawal
requires a stop, the application stays in `withdrawing` until the visit
confirms the outcome of cancellation.

The visit Flow books and polls the provided service. An operator stop or a
durable 21-day deadline runs cancellation even when booking is in flight.
Each Dex visit run has one booking reference. Cleanup settles that reference
before the visit closes and becomes eligible for rebooking.

## Run locally

Use Python 3.11 or later. Install the pinned dependencies with uv.

```sh
uv venv .venv
UV_CACHE_DIR=.uv-cache uv pip install --python .venv/bin/python -r requirements.txt
sh check.sh
```

Connect to your Dex server using `DEX_ADDRESS`. To start a separate local
server, first select free gRPC and web ports. For example, if 8811 and 8812
are free, run this in its own terminal.

```sh
dexcli dev --dex-port=8811 --web-port=8812 --zd-data-dir=.dex/dev-8811 \
  --server-log-folder=.dex/dev-8811-logs --flow-rendering-dir=.dex/definitions \
  --connectors-mcp=false --open=false
```

Set `DEX_ADDRESS=127.0.0.1:8811` in the worker and controller terminals for
that example. The worker reads `DEX_TEST_SERVICES_URL` at startup. Start the
worker and wait for its readiness message.

```sh
.venv/bin/python controller.py worker
```

Run controller commands from another terminal. Each command prints JSON.
A decision or withdrawal result of `accepted` confirms receipt. Use
`status` for the committed outcome.

```sh
.venv/bin/python controller.py start A-42 "Jamie Chen" "Scout"
.venv/bin/python controller.py status A-42
.venv/bin/python controller.py decide A-42 approved
.venv/bin/python controller.py withdraw A-42

.venv/bin/python controller.py start-visit V-17 --applicant "Jamie Chen" --animal "Scout"
.venv/bin/python controller.py visit-status V-17
.venv/bin/python controller.py stop-visit V-17
.venv/bin/python controller.py retry-visit V-17
```

Counselors can send `approved` or `declined` at `awaiting_counselor`.
`withdraw` applies throughout the open application. `status` shows the
visit number, its latest observed status, and `stopped_visit_number` when
withdrawal cancelled the visit. The closed record is available for the Dex
server's configured retention period.

## Business assumptions

- Each application number maps to a stable visit number. If another party
  already owns that number, the application records `visit_conflict`.
- Dex opens a one-second arbitration window when the workflow receives a
  visit result or counselor decision. A withdrawal admitted before the
  arbitration commit wins. The first accepted counselor decision supplies
  the candidate. An already closed application keeps its outcome.
- A visit that reaches the deadline while still scheduled is cancelled and
  marked `expired`. A stopped or expired visit declines an open application
  unless its applicant also withdrew during arbitration.
- Staff can rebook a settled standalone visit under the same visit number.
  A visit attached to an application can be rebooked after the application
  is approved or declined. The application stays pinned to its original
  visit run. A deliberate retry creates a new run and booking reference.
  Use the same `--request-id` to replay that retry while it is the latest run.
  `stop-visit --run-id ID` targets a specific run when replaying a stop.
