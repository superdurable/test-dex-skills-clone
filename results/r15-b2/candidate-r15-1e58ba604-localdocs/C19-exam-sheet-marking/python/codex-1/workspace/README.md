# Exam marking with Dex

A marking session is a Dex Flow addressed by session number. Dex stores the
FIFO queue (up to 2,000 waiting sheets), up to 10 reserved grading slots, and counts. Admission, dispatch, and
completion use the same lock. Completion closes the session in the same
commit that observes an empty queue and releases the final slot. Stations
can resend the same sheet after back pressure. Each accepted sheet has a
stable grading number, and each scoring attempt is a separately tracked
top-level Flow. The session learns the terminal status of the exact attempt
it dispatched before releasing the slot.

A regrade uses the same queue and license while the session is open. After it
closes, a separate dispatcher for that session number handles regrades with
the same limits. The closed session's counts describe the work through its
closure. A sheet that has received a score counts as graded once, even if
regraded. Waiting and being graded include scheduled regrades while the
session is open. Failed counts sheets that exhausted scoring without a score
and are currently outside the queue. Markers may regrade a failed sheet.

The initial batch contains 1 to 2,000 sheets and is admitted atomically.
Sheet IDs identify physical sheets within a session. A duplicate carries the
same candidate number, and conflicting candidate numbers are rejected.
Session numbers are single-use for as long as Dex retains their records.
Scoring permits one HTTP attempt per grading run. After an ambiguous failure,
Dex holds the grading slot for the provider's one-hour response bound before
allowing more work in that slot. The scoring contract does not specify
idempotency, so the marker initiates any further attempt as a regrade.

## Run locally

Install the dependencies with Python 3.11 or later.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install .
make check
```

Set `DEX_ADDRESS` to the Dex server address. To start a local server, choose
two available ports and a dedicated state directory. For example, start Dex in
one terminal if ports 8821 and 8822 are available.

```sh
dexcli dev --dex-port 8821 --web-port 8822 --zd-data-dir .dex-local/state \
  --connectors-mcp=false --open=false
```

Start the worker in a second terminal with the provided
`DEX_TEST_SERVICES_URL` in its environment.

```sh
export DEX_ADDRESS=127.0.0.1:8821
.venv/bin/python -m marking worker
```

Run the controller from another terminal with the same `DEX_ADDRESS`.

```sh
cat > batch.json <<'JSON'
[{"sheet_id":"SH-1001","candidate_number":"C-1001"}]
JSON
.venv/bin/python -m marking start SESSION-7 batch.json
.venv/bin/python -m marking submit SESSION-7 SH-1002 C-1002
.venv/bin/python -m marking session SESSION-7
.venv/bin/python -m marking grading "$GRADING_NUMBER"
.venv/bin/python -m marking regrade "$GRADING_NUMBER" --request-id marker-request-001
```

Set `GRADING_NUMBER` to a value returned by `start` or `submit`. Each command
prints JSON. A station retries a `full` or `busy` response and stops sending
to that session on `closed`. The controller acknowledges an identical
resubmission while the session remains open. Reuse the regrade request ID
when retrying the same marker action. Use a fresh ID for each deliberate
new attempt. The grading lookup shows the latest accepted attempt.

The controller also exposes these operations as async methods on
`marking.controller.Controller`. Its worker and controller share the same
Dex definitions. `make check` compiles Python and validates both Flow
Definition Graphs with the installed `dexcli`.
