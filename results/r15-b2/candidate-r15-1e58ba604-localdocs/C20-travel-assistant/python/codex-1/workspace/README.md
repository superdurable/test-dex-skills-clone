# Travel assistant

One open Dex Flow per employee owns the FIFO queue, the selected model, the
active answer, approval, and the bounded model context. The controller is a
Python API and a JSON command-line client.

An idle Flow waits for a queue signal. Beginning a turn takes the oldest
message and snapshots the model choice. Generation streams provisional text
and commits either the answer or an exact tool request. Read tools run
directly. Card operations first wait for an explicit decision bound to the
request ID. Admission of the approved operation commits before its first
provider call. Every retry uses the same reference and original arguments.

Stop targets a turn ID. It cancels generation, read tools, and approval waits.
An admitted card operation settles and records its result before the queue
advances. A later message waits behind an unanswered approval.

The worker archives each settled turn in SQLite using immutable sequence
numbers. Dex publishes the archive cursor only after the SQLite transaction
commits. The controller overlays the unarchived turn from the same Dex
snapshot so saving a turn does not create a pagination gap. The transcript
can grow independently of the size of the Dex run. The rolling summary and
recent turns stay in Dex.

## Run

Use Python 3.11 or later and a running Dex server. Set `DEX_SERVER_ADDRESS`
if it listens somewhere other than `127.0.0.1:8801`. The worker reads the provided
`DEX_TEST_SERVICES_URL`. Run the worker and controller with the same
`TRAVEL_STATE_DIR` (default `.travel`) on the same machine. Keep the Dex
server data and the transcript database on persistent storage.

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python controller.py worker
```

Once the worker prints that it is ready, run these commands from another terminal.

```sh
.venv/bin/python controller.py start employee-42
.venv/bin/python controller.py send employee-42 "Book a flight for my trip"
.venv/bin/python controller.py state employee-42 --limit 20
.venv/bin/python controller.py approve employee-42 REQUEST_ID
.venv/bin/python controller.py reject employee-42 REQUEST_ID
.venv/bin/python controller.py stop employee-42 TURN_ID
.venv/bin/python controller.py model employee-42 careful
.venv/bin/python controller.py stream employee-42 --timeout 5
```

Call `start` again to obtain the same conversation. `state` returns the
selected model, the active turn and its model, any `active.approval` with its
exact tool and arguments, and the queued messages in order. Pass `next_after`
back to `state --after` for the next history page. Use the active turn's
`id` with `stop`, and its approval's `id` with either `approve` or `reject`.
A decision or Stop with a stale ID returns `accepted: false`. For a retry of
an ambiguous send, reuse a unique `--message-id` within Dex's RPC replay window.

`stream` returns one JSON frame at a time, or `null` on timeout. Pass each
`resume_token` to `stream --resume-token` to continue. Each frame contains
the full provisional text for its turn, generation, and attempt. Display it
only while `active.phase` is `generating`, its `turn_id` matches the active
turn, and `revision` matches the number of committed entries in that turn.
Reconcile with `state` after Stop, completion, or reconnect. A stopped answer
keeps its committed history, including card results that arrive later.

## Operational assumptions

- The controller runs in a trusted environment. A calling application supplies
  the authenticated employee identifier and must restrict access to that
  employee's conversation.
- A committed admission is the point at which an approved operation is in flight.
  Stop ends the answer at once. Later queued answers wait while the admitted
  operation settles. Uncertain provider responses retry with the original
  reference until the service gives a definitive result.
- Queued messages follow Dex admission order. The queue uses Dex's per-channel
  limit of 1,000 pending messages. The archive pages independently of that limit.
- The supplied model emits at most one tool call per completion. An answer can
  run up to four tools in successive completions. Live text is provisional,
  and only committed entries appear in the durable transcript.
