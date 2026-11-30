# Travel assistant

Each employee has a single long-lived Dex Flow. A FIFO wake channel and the
same transaction's queue snapshot track messages until a turn claims them.
The turn captures the current model preference on admission. Model output
streams through Dex while the answer is generated.

A mutation proposal stores its validated arguments and its own request ID.
Approval must name that ID. A separate locked admission Step commits the
start before the unlocked mutation Step calls the provider. The provider
receives the same reference on every attempt. Stop cancels generation and
read-only tools immediately and revokes a proposal that has not been admitted.
An admitted mutation settles and its outcome is saved before the queue advances.

Dex stores recent context and a rolling summary. An append-only bbolt archive
stores finalized turns and is paged by turn number. The archive write precedes
the Dex commit that advances its visible cursor. The current turn and waiting
messages are available from the state endpoint even while a turn is being
archived.

## Run locally

Use Go 1.25 or newer and a running Dex Server with named pull task queues
(Dex server protocol 5 or newer). Set `DEX_TEST_SERVICES_URL` to the provided
service base URL, then build and start the controller and Worker together.

```sh
go build -o travel-assistant ./cmd/travel-assistant
DEX_ADDRESS=127.0.0.1:8801 TRAVEL_LISTEN_ADDR=127.0.0.1:8080 \
  TRAVEL_DATA_DIR=./data ./travel-assistant &
travel_pid=$!
echo "travel-assistant PID=$travel_pid"
```

`DEX_ADDRESS`, `TRAVEL_LISTEN_ADDR`, and `TRAVEL_DATA_DIR` default to the values
above. `DEX_TASK_QUEUE` defaults to `travel-assistant`. Use the same Dex state,
queue name, and transcript data directory on restart. Run a single controller
and Worker instance per archive and keep both the Dex state and the archive on
persistent storage. To stop the process started above, use
`kill -TERM "$travel_pid"`.

## Controller API

The employee is a stable, URL-encoded company employee ID. This minimal
controller assumes a trusted local caller. In a deployed integration the
caller must authenticate employees and derive the path ID from that identity.

In the table, `{c}` is `/conversations/{employee}`. Send JSON for requests with
a body.

| Method and path | Input and result |
| --- | --- |
| `GET /healthz` | Worker registration readiness |
| `POST {c}` | Start or reopen the same running conversation. Returns `flow_id` and `run_id`. |
| `GET {c}` | Current model preference, optional active turn, its committed messages and pending approval or operation, queued messages, and `archived_through`. |
| `POST {c}/messages` | `{"text":"Search flights from SFO to JFK"}`. Returns 202 and a `message_id`, which becomes the turn ID. |
| `POST {c}/approval` | `{"request_id":"tool-…","approved":true}`. Copy the ID from the pending approval after displaying its tool and arguments. Use `false` to decline. |
| `POST {c}/stop` | `{"turn_id":7}` using the active turn ID in state. Stops that answer and preserves any admitted mutation. |
| `PUT {c}/model` | `{"model":"careful"}` or `{"model":"fast"}`. Applies when the next turn begins. |
| `GET {c}/history?limit=20&before=42` | Finalized turns, newest first, with each turn's messages in order. Omit `before` for the latest page. Pass `next_before` as the next page's `before`. |
| `GET {c}/stream?turn_id=7` | Server-sent `answer` events with cumulative text for one `turn_id`, `round`, and `attempt`. The turn filter is optional. Resume with `Last-Event-ID` or `?resume=…`. |

For a reload, fetch state, render its active turn and queued messages, and
request history with `before=archived_through+1` to page through exactly the
history visible at that snapshot. Live events replace the in-progress text
for their round. Use committed state and history when a turn ends or is
stopped. The live stream is a bounded replay buffer. On Stop the transcript
keeps the partial text if its latest snapshot is available.

The supplied model proposes one tool per round. A proposal uses the model's
arguments, which the caller shows for confirmation before approving. Prompt
context uses a rolling summary and up to eight recent turns. The archived
transcript retains the full saved messages.

Messages are answered in admission order. An outstanding approval pauses
that turn until approval, decline, or Stop. Stop takes effect at its Dex
commit. A mutation counts as started at the admission commit, and the next
turn begins after the stopped mutation's result is saved. A stale turn or
approval ID returns 409. Ambiguous mutation failures retry using the same
provider reference for up to 24 hours, after which the transcript records
an unconfirmed result with the request ID.

Use a unique `Idempotency-Key` for each logical write and reuse it when
retrying that write after an uncertain response. Dex remembers recent RPC
request IDs. Approval and Stop additionally check the current turn's
request or turn ID. Messages are limited to 8 KiB each, and the pending
queue accepts up to 512 messages or 256 KiB of text per employee. A full
queue returns 429.

## Verification commands

```sh
go vet ./...
go test ./...
dexcli visualize conversation/flow.go --json --out -
```
