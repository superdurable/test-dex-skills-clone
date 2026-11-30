# Marking sessions

A marking session owns its waiting queue, its ten grading slots, and its
progress. The first batch reserves up to ten slots in the same commit that
creates the session. Intake and completion share a Dex Attribute lock.
Completion takes the next waiting sheet or closes the empty session in that
commit. An intake receipt and its work are committed together.

Each grading number identifies a separate Dex Flow that owns the sheet, the
latest grading result, and its regrade history in Dex. A reserved slot starts
or invokes that Flow. The grading Flow stores the score before reporting the
result back. A duplicate report cannot release a slot twice.

## Run

Use Python 3.11 or newer and a compatible Dex Server. The controller uses
plaintext gRPC to a local Dex server. Install the pinned released packages.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Point `DEX_ADDRESS` at the running Dex gRPC endpoint. It defaults to
`127.0.0.1:8801`. Run the worker in a dedicated terminal with
`DEX_TEST_SERVICES_URL` set to the supplied scoring base URL. Wait for
`Marking worker ready`.

```sh
.venv/bin/python -m marking.controller worker
```

From another terminal with the same `DEX_ADDRESS`, create a first batch and
use the controller. Every command returns JSON.

```sh
printf '%s\n' '[{"sheet_id":"SH-1001","candidate_number":"C-01"}]' > batch.json
.venv/bin/python -m marking.controller start SESSION-1 batch.json --request-id initial-1
.venv/bin/python -m marking.controller submit SESSION-1 SH-1002 C-02 --request-id station-1-2
.venv/bin/python -m marking.controller session SESSION-1
.venv/bin/python -m marking.controller grade GRADING_NUMBER
.venv/bin/python -m marking.controller regrade GRADING_NUMBER --request-id review-1
.venv/bin/python -m marking.controller grade GRADING_NUMBER --operation OPERATION
```

The controller assigns grading numbers and returns them from `start` and
`submit`. Use the operation returned by `regrade` to read that attempt. An accepted grading number becomes readable when its job starts.
A station receiving `retry_later` can repeat the same request with backoff.
`closed` means the session has ended. Use the same request ID and payload when
retrying an uncertain response. Request IDs are scoped to the session and
action for intake, and to the grading number for regrades.

## Behavior and assumptions

- Session numbers are unique and the initial batch contains 1–2,010 sheets.
  The first ten can reserve grading slots immediately and the remaining
  sheets wait. New work enters the queue in admission order.
- Session progress reports successful sheets, reserved grading slots, waiting
  work, and failed sheets. A successful regrade updates the existing job under
  its grading number and does not count the sheet twice.
- Regrading while the session is open uses its existing queue. After closure,
  regrades go through a separate dispatcher for that session number with the
  same ten-slot and 2,000-waiting limits. The closed session retains its final
  counts. Closed session lookups and intake receipts follow the Dex server's
  closed-run retention policy.
- The scoring service documents a one-hour upper bound and provides no
  idempotency contract. A definite failure is recorded on the grading job.
  If a call is interrupted with an uncertain outcome, its slot stays reserved
  for 61 minutes after interruption is detected. The job records failure and
  can then be regraded by a marker. This keeps an outstanding scoring call
  inside the ten-slot limit.
