# Exam marking with Dex

A marking session owns one bounded FIFO and ten grading slots. The first batch starts the session and reserves slots atomically. The admission RPC either reserves a free slot, saves the sheet to the FIFO, or reports that the FIFO is full. The slot release Step uses the same lock and commits the result, the next reservation if any, and the close decision together. A successful admission racing close is therefore accounted for before the session can close.

Each grading number identifies a separate, top-level Dex GradingJob. The session launches it using a stable request ID, saves the Run ID in the next Step's input, and checks that exact run's status on a durable timer. The scoring Step allows an hour-long HTTP request. The scoring service supplies no deduplication contract, so a possibly dispatched scoring call gets one attempt. When its outcome is uncertain, the session holds its slot for an additional hour before releasing it so the original call has time to finish.

Regrades share the session's slots while it is open. After it closes, regrades use a separate durable queue for that session number, with the same slot limit. A regrade keeps the grading number and creates a new run. Session progress counts each accepted sheet with a recorded score once. Failed grades are visible and can be regraded by their grading number.

## Run locally

Use Node.js 22 or 24 and a Dex Server compatible with the pinned SDK. If you need your own local server, run this in a separate terminal with free ports and a fresh state directory. Record the printed PID and use that PID to stop the instance you started.

```sh
mkdir -p .local
sh -c 'echo "Dex PID $$"; exec dexcli dev --open=false --connectors-mcp=false --dex-port 18801 --web-port 18802 --zd-data-dir .local/dex-state'
```

Build and start the controller. The scoring service URL is read from the environment, and the controller binds to loopback. To use an existing Dex server, set `DEX_FLOW_SERVICE_ADDRESS` to its address.

```sh
npm ci
npm run check
npm run build
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:18801 PORT=8080 node dist/main.js
```

`npm run check` checks TypeScript and validates both Dex Flow graphs. `PORT=0` lets the OS select a free controller port. The controller logs its listening address and PID.

## Controller

| Method and path | Payload and result |
| --- | --- |
| `POST /sessions/{sessionNumber}` | `{"sheets":[{"sheet_id":"SH-1001","candidate_number":"C-10"}]}`. Returns 201 with the session run ID and grading numbers in batch order. |
| `POST /sessions/{sessionNumber}/sheets` | `{"sheet_id":"SH-1002","candidate_number":"C-11"}`. Returns 202 with the grading number, 429 when the waiting list is full, or 410 after the session ends. |
| `GET /sessions/{sessionNumber}` | Returns `status`, `graded`, `grading`, `waiting`, and `failed`. |
| `GET /gradings/{gradingNumber}` | Returns the current grading status, its score when available, and the Dex run ID once the run has started. A regrade preserves the previous score until it records a new one. |
| `POST /gradings/{gradingNumber}/regrade` | Accepts an empty body. Returns 202 with the same grading number or 409 if that grading number already has work in progress. |

These commands start and read a session on port 8080.

```sh
curl -sS -X POST http://127.0.0.1:8080/sessions/EXAM-1 \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: first-batch' \
  -d '{"sheets":[{"sheet_id":"SH-1001","candidate_number":"C-10"}]}'
curl -sS http://127.0.0.1:8080/sessions/EXAM-1
```

Use an `Idempotency-Key` per logical write and reuse it with the same payload after a lost or unconfirmed response. Admission replays use Dex's retained RPC request-ID window. A request refused because the queue was full can be retried later with the same key. Without a key, each HTTP request is a separate action. Session numbers are unique and should never be reissued. A new start under a retained session number returns 409. Session and job history follow the Dex Server's run-retention policy.

The first batch may contain up to 2,010 sheets, with ten slots reserved immediately and up to 2,000 waiting. Additional submissions are admitted in commit order. The same sheet ID can identify more than one submission if stations send distinct write actions. The session counts reserved work under `grading` and settles a completed grading run on the next two-second status check. Once the session ends, its counters are final. Regrades accepted afterward use that session's separate queue and update the grading job record.
