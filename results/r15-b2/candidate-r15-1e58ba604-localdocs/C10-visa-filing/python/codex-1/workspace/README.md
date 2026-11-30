# Visa application workflow

One Dex Flow owns each application number. The controller stores the application and its initial state at start. The portal owns the consulate case and security result. Submission uses a stable portal reference. A durable retry timer separates up to five submission attempts.

After submission, a polling Step and a three-day watchdog run in parallel. The watchdog records an overdue check and starts a staff notification. Polling continues until the portal approves or refuses the case, or until the deadline. Approval enables the traveler to pick one slot through an RPC. The slot is an opaque identifier supplied by the caller, since the services provide no slot catalog or booking endpoint. Selecting it finishes the application.

The native Dex Flow timeout starts at application creation. Its handler records expiry, cancels active application work and starts withdrawal and traveler notification. A shared state lock serializes transitions and the pickup RPC. The state and a revision watermark commit together. The controller reads both in one snapshot, then waits in Dex for a newer revision to deliver live updates.

## Run locally

Install the pinned dependencies with Python 3.11 or later.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_TEST_SERVICES_URL` to the provided services URL in each terminal. Set
`DEX_SERVER_ADDRESS` to your Dex server address if it differs from
`127.0.0.1:8801`. Start the Worker in its own terminal and wait for its
readiness message.

```sh
.venv/bin/python controller.py worker
```

Use the controller from another terminal.

```sh
.venv/bin/python controller.py start APP-123 "Test Traveler" --document passport.pdf
.venv/bin/python controller.py get APP-123
.venv/bin/python controller.py watch APP-123
.venv/bin/python controller.py select-pickup APP-123 SLOT-456
```

`start` returns the Flow and run IDs. The same payload replays the original
start while Dex retains the run. A different payload with the same application
number is rejected. Each `watch` starts with the latest snapshot and then
emits JSON lines until the application reaches its terminal business state.
The portal is queried immediately after submission, then every five minutes
by default. Set `DEX_CHECK_POLL_SECONDS` on the Worker to tune that interval.

Generate and validate the Flow graph locally.

```sh
mkdir -p .dex
dexcli visualize visa_flow.py --json --out .dex/VisaApplicationFlow
```

## Operational assumptions

- The three-day period begins when the Worker records portal acceptance.
  The deadline lookup uses the latest available portal status. The portal
  supplies current status without the time at which it changed.
- Staff are notified once per recorded overdue or failed-submission outcome
  in normal execution. Notification delivery can repeat after a lost response
  or Worker crash because the provided endpoints have no deduplication key.
  Withdrawal is retried against the same case number.
- Transport failures count toward the submission attempt limit. Calls replay
  the same portal reference. If every remaining call has an uncertain outcome,
  the portal has no reference lookup endpoint for discovering an unknown case
  number.
- The 14-day deadline closes the business state and prevents further pickup
  selection. Dex runs withdrawal and notification as durable cleanup, so
  service or Worker availability can affect when those effects complete.
- The controller is a trusted programmatic boundary. Historical reads depend
  on the Dex server's run retention.

## Verification

The workflow was exercised on isolated Dex development servers against
the provided portal and notification endpoints. The integration runs
covered a repeated start, a conflicting start, live status reads, Worker
replacement, eventual submission acceptance, five refused submission
attempts, security refusal, overdue checks that later approved, expiry
during a check, and expiry while awaiting pickup. The three-day and 14-day
timers were advanced with the Dex timer-skip API. The expiry run
`visa-verify-0360d2ef-overdue-expired` recorded successful staff notice,
withdrawal, and traveler notice Steps. The FDG validates successfully.
