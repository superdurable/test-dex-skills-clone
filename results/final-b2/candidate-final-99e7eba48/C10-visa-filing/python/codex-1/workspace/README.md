# Visa application process

A Python Dex Flow owns one application, identified by its application number. The controller starts the Flow, submits the only human action (pickup selection), reads retained state and tails check observations. The stub portal returns a deterministic case number and `approved`; notification and withdrawal are no-op functions. They never contact outside services.

## Run locally

Requires Python 3.12 or newer and `dexcli` (verified with 1.48.0). In separate terminals:

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$(dirname "$(command -v python3.12)"):$PATH" dexcli visualize visa_flow.py --schema-version 2.0 --json --out definitions/visa
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
.venv/bin/python controller.py --server 127.0.0.1:8801 worker
```

Use the actual server address printed by `dexcli dev` if it selects another port. With the worker running:

```sh
.venv/bin/python controller.py start V-123 'Alice' passport photo
.venv/bin/python controller.py state V-123
.venv/bin/python controller.py watch V-123
.venv/bin/python controller.py pickup V-123 '2026-12-01 10:00'
```

`start` returns the run ID. Repeating the same request uses the same request ID; a different payload for the same application number conflicts. `pickup` returns whether the action was accepted; check state separately for completion. `watch` prints the current state then Stream messages with resume tokens. Supply `--token TOKEN` to resume. A stream is best effort and may repeat or lose observations, including on restart; reconnect and read state for the current value. A stream with no token can include earlier observations after the initial snapshot.

## Decisions and boundaries

* The portal reference is the application number. Submission retries up to five attempts, with a short bounded call and stable reference; the exhausted route records submission failure and notifies staff. A real adapter must honor the reference and resolve unknown submission outcomes with the portal.
* Polling starts after submission; it samples every 30 seconds. The three-day Timer starts when the security check begins. The status recorder and deadline use the same lock so only one decides the race. A refused check and an overdue check are terminal outcomes; overdue does not continue polling. This is an assumption because the requested process does not specify recovery from overdue.
* Approval permits one pickup slot, and selecting it finishes the application. The slot is supplied as a nonempty string; slot availability and format are outside this stub.
* A 14-day Flow timeout starts at Flow creation and runs an expiry Step, which withdraws by application reference (even when the case number is not known) and notifies the traveler. The stub accepts withdrawal without a case number; a real portal must support lookup by reference and idempotent withdrawal. Notifications require the stable operation keys supplied to the stub to avoid duplicates after retries. Expiry completion can be delayed by an unavailable worker or integration, although Dex schedules timeout handling at the deadline.
* The portal does not push changes, so a status change cannot be known until the next lookup, and changes that occur between lookups cannot be observed. Dex Streams are best effort; this implementation cannot guarantee delivery of every observation to a connected or disconnected viewer. The latest observed status is durable in an Attribute. A requirement for guaranteed delivery of every observation would need a durable event log and a cursor-based consumer; guaranteeing every portal transition would additionally require portal-side event history or notifications.
* Documents are string identifiers, not file uploads. The controller is a local trusted boundary with no authentication or authorization. Add these before exposing it to travelers. No connectors are required for the explicitly requested fixed functions.

## Verification

The FDG 2.0 definition is generated from `visa_flow.py`. The happy path was exercised against local `dexcli dev`: application `VISA-001` received `CASE-VISA-001`, was approved, accepted a pickup slot, and finished. The five-failure, three-day and fourteen-day paths require further real-server validation; no real portal or notification delivery was tested.
