# Translation service

A customer gets a submission number when Dex commits a new Submission Flow.
That Flow owns delivery to the customer's account. Refusal or temporary
unavailability leads to another offer on a durable Dex timer.

Each of the four Account Flows owns a FIFO of admitted documents and a set of
reserved translation slots. Account admission, dispatch, slot release, and
close share one Dex lock. Dispatch atomically moves a waiting document into
one of 25 slots and schedules its tracker. A tracker starts one independently
addressable Translation Flow, then waits for its terminal status before
releasing the slot. Waiting capacity is 500 per account.

Closing freezes dispatch while reserved work finishes. The account then
shows `closed` and its dispatcher stops. Its durable waiting list stays in
place. A submission created after the close request can reopen the account
once it has drained. A submission created during the drain keeps trying
until that point. Older overflow offers alone leave the account closed.

## Run

Use Python 3.11 or later, a compatible Dex server, and the provided
`DEX_TEST_SERVICES_URL` environment variable. The worker reads the URL on
startup. The controller reads `DEX_ADDRESS`, defaulting to `127.0.0.1:8801`.
Use `--dex-address HOST:PORT` before the command to override it.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python controller.py worker
```

Run the remaining commands in a separate terminal. They print JSON.

```sh
.venv/bin/python controller.py submit acme terms.pdf de
.venv/bin/python controller.py submission "$SUBMISSION_NUMBER"
.venv/bin/python controller.py accounts
.venv/bin/python controller.py close account-1
.venv/bin/python controller.py translation "$TRANSLATION_NUMBER"
.venv/bin/python controller.py stop "$TRANSLATION_NUMBER"
.venv/bin/python controller.py retry "$TRANSLATION_NUMBER"
```

Set the number variables from the JSON returned by `submit`. The submission
is visible as soon as Dex accepts it. Its translation is visible once the
account dispatches it. A retry uses a new durable submission and goes through
the same account limits. Repeating an operator retry while it is queued
returns the existing retry. The public translation number stays the same.

## Operating assumptions

- Accounts are named `account-1` through `account-4`. Stable SHA-256 routing
  keeps a customer on the same account across restarts.
- Dispatch reserves capacity as the logical start. The running count includes
  these reservations through terminal reconciliation. Close stops dispatch
  and leaves accepted waiting documents parked, in order. The stable account
  identity stays available for state reads and the next intake.
- A vendor call can take six hours. The SDK attempt and heartbeat windows
  cover the call, and all retries reuse the public translation number as the
  vendor idempotency reference. A definitive rejection is visible as failed.
  Uncertain outcomes keep their slots while the worker resolves them.
- Stop prevents a scheduled translation from beginning when it wins the race
  to the start decision. Once translating, the vendor call can settle before
  the job becomes stopped. A stopped job may therefore show a vendor job ID.
  Retry is available after a failure or stop.
- Translation lookups and retries use Dex's retained job history. Set Dex's
  closed-run retention to cover the operational lookup and retry window.

## Source checks

```sh
.venv/bin/python -m compileall -q *_flow.py controller.py model.py
for flow in account submission translation; do
  dexcli visualize "${flow}_flow.py" --json --python .venv/bin/python
done
```
