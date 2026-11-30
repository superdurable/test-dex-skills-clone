# Visa application process

One Dex Flow owns each application number. The Python worker calls the portal and notification endpoints in SERVICES.md. The controller offers both a Python API and a command-line interface for starting an application, choosing a pickup slot, reading state, and watching committed changes.

## Process model

- Submitting uses the same portal reference across all attempts. After the fifth unsuccessful attempt the Flow records submission failed and sends a staff notice.
- Acceptance starts the three-day check clock and two durable Steps. One polls the portal and records changes. The other marks the check overdue and schedules a staff notice if no final result has been observed by the cutoff. Polling continues after escalation. The overdue flag remains in the record even if the portal decides later.
- Refusal finishes the application. Approval opens pickup selection. The first accepted slot finishes the business process, and a Channel wakes the waiting Step to close the Flow.
- The 14-day Dex Flow timeout starts with the application. It records expiration and cancels pending work, then withdraws any known case and notifies the traveler. Withdrawal and notification use separate retry checkpoints.
- The controller reads the current view and its revision atomically. A Dex Attribute wait on the revision wakes watchers when a newer view commits.

## Run locally

Use Python 3.11+ and a running Dex server. Install the pinned releases and set the worker's service URL to the endpoint supplied for your environment.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt

export DEX_SERVER_ADDRESS=127.0.0.1:8801
python visa_controller.py worker
```

Run the commands below in another terminal with the same Dex address and virtual environment.

```sh
python visa_controller.py start VIS-100 "Sample Traveler" passport.pdf itinerary.pdf
python visa_controller.py watch VIS-100
python visa_controller.py read VIS-100
python visa_controller.py choose-pickup VIS-100 "2026-12-03T11:00:00-08:00"
```

The start command returns the Dex run ID. Read emits a JSON snapshot. Watch emits newline-delimited JSON immediately, then emits newer snapshots while the run is active. A consumer can reconnect with the same application number. Pickup returns a JSON acceptance or rejection and exits with status 1 on rejection. Python callers can use `async with connect(address) as controller` and the same four methods.

Render and validate the Flow Definition Graph with the installed Dex CLI.

```sh
mkdir -p .dex-local/definitions
dexcli visualize visa_flow.py --json --python .venv/bin/python --out .dex-local/definitions/visa
python -c 'import json; assert json.load(open(".dex-local/definitions/visa.json"))["valid"]'
```

## Assumptions and service guarantees

- Application numbers are unique agency identifiers. An identical start request can be retried while its Dex run is retained. Retained reads follow the Dex server's configured retention period.
- The slot is an opaque identifier or label from the caller. The first selection accepted after approval is final. The provided services have no slot inventory endpoint.
- The three-day clock starts when submission is confirmed. The portal exposes its current check status but supplies no decision timestamp. A final status first observed after the cutoff counts as overdue. The worker polls immediately after submission and every ten seconds while the check is pending. Set `VISA_POLL_SECONDS` on the worker to change the polling interval.
- Dex enforces the application deadline with a durable timeout. The worker also rejects pickup at or after the cutoff. The timeout records expiration before performing cleanup, and Dex resumes cleanup when a worker is available.
- The portal deduplicates submissions by the application number used as the reference. The documented API can only withdraw a known case number. If the portal accepts a submission but every attempt to obtain its case number fails, the agency must reconcile that case with the portal. Notification delivery can repeat if the service accepts a request and the worker loses the response or its Dex commit.
