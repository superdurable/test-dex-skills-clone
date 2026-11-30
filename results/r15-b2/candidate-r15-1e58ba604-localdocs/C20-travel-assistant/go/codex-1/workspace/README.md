# Travel assistant

One long-lived Dex Flow per employee owns the FIFO inbox, selected model, active
answer, approvals, and the transcript watermark. A turn takes a snapshot of the
selected model when dequeued. Model and read-tool steps run outside the state
lock. Their result steps compare the current phase and turn before progressing.

An approval identifies one persisted tool call. A separate admission step
commits the approved call as in flight before its effect step can run. Stop
cancels model and read-tool work and withdraws any approval before admission.
An admitted card operation drains through its durable result step, even when
Stop has already ended the answer. Dex retries use the same provider reference.
The next turn starts after the current turn and any card result are saved.

SQLite owns the immutable full transcript. The archive step inserts a whole
turn idempotently before Dex publishes its sequence watermark. History pages
read through that watermark. Dex keeps a rolling summary and sends it with a
bounded recent window. Live answer snapshots use a Dex Stream.

## Run locally

Use Go 1.24 or newer, a C compiler for SQLite, and a Dex server compatible
with the pinned Go SDK. The worker reads the provided service address from
`DEX_TEST_SERVICES_URL`.

```sh
go build -o travelctl ./cmd/travel
export DEX_ADDRESS=127.0.0.1:8801
./travelctl worker
```

Set `DEX_ADDRESS` to your running Dex server. The defaults for the local
archive and disposable SDK cache are `./travel.db` and `./.travel-cache`.
Override them with `TRAVEL_DB` and `TRAVEL_CACHE_DIR`. Keep the Dex state and
the transcript database across worker restarts and use the same archive on
each restart. This local application uses a single worker host for SQLite.

Run controller commands from another terminal with the same `DEX_ADDRESS`.

```sh
./travelctl start employee-42
./travelctl send employee-42 "Find a flight from SFO to JFK"
./travelctl state employee-42
./travelctl history employee-42 0 20
./travelctl watch employee-42
```

| Command | Input and behavior |
| --- | --- |
| `start EMPLOYEE` | Starts or returns the conversation for the stable employee ID. |
| `send EMPLOYEE TEXT [REQUEST_ID]` | Queues the message and returns its turn ID. |
| `model EMPLOYEE fast\|careful [REQUEST_ID]` | Sets the model for the next dequeued turn. |
| `approve EMPLOYEE APPROVAL_ID` | Approves the current exact request shown by `state`. |
| `deny EMPLOYEE APPROVAL_ID` | Declines the current exact request. |
| `stop EMPLOYEE TURN_ID` | Ends that answer. An in-flight card operation still settles and is saved. |
| `state EMPLOYEE` | Returns the active turn, its committed messages, any pending approval or in-flight operation, and the FIFO inbox. |
| `history EMPLOYEE [BEFORE [LIMIT]]` | Returns saved messages in chronological order within a page. Start at `0` and pass each `next_before` to fetch the previous page. |
| `watch EMPLOYEE [RESUME_TOKEN]` | Tails live answer snapshots as newline-delimited JSON. |

The trusted controller supplies the employee ID. In a deployed employee-facing
client, bind that ID to the authenticated user. An approval remains pending
until the employee decides or stops the turn. The inbox accepts up to 100
waiting messages per employee. Use the same optional request ID to retry a
send or model change after an ambiguous response within Dex's deduplication
window.

On reload, read `state` and the newest `history` page. If their
`last_sequence` watermarks differ, refresh the older view before combining
the active messages and archived messages. Show the pending approval's
tool and arguments before sending the decision. For live text, replace the
displayed text for the matching turn and round with each cumulative snapshot,
using the attempt number and optionally resuming from the last token. Refresh
durable state when the answer stops or completes. Fully committed assistant
messages and tool results are saved. A stopped model attempt can leave
transient text visible only in the live stream.

## Checks

```sh
go test ./... && go vet ./... && go build ./... &&
  dexcli visualize travel/flow.go --json --lint app --out -
```

The isolated Dex development run used the provided HTTP services. It verified
live text, Stop during generation and during a booking, restart recovery for
pending approval and queued messages, exact approval and denial, a booking
timeout after application, cancellation, FIFO processing, model switching,
summary compaction, and gap-free pagination. The scripted model proposed a
fixed booking number for cancellation, which appeared in the approval details.
The FDG check passed with one advisory about declaring a required state lock.
The pinned SDK supports registering the same lock on every state writer,
which this Flow does.
