# Exam marking

A marking session is one Dex Flow identified by session number. Its first batch
opens the session and reserves up to ten grading slots. Start, admission and
settlement keep the FIFO backlog at or below 2,000. Admission and settlement use
the same Dex Attribute lock. Each settlement either hands its slot to the next
sheet, frees it, or closes the session in the same commit. No process-local
queue or counters are used.

A grading number identifies an independent top-level Dex Flow. The session
starts it with a stable request ID and uses a durable Timer between completion
checks. Each deliberate regrade creates a new run under the same grading number.
While a session is open, regrades use its existing queue and license slots.
After it ends, a separate dispatcher for that session number uses the same
limits and leaves the original session closed.

A returned scoring error is recorded in the grading run. An interrupted scoring
request holds its license slot for the service's maximum call duration before
recording failure. The scoring API does not document deduplication, so an uncertain
scoring call is never automatically repeated. Markers can request a new run after
a failure settles.

The session reports counts of scored sheets, reserved grading slots, queued
jobs and failed initial grades. A regrade does not add a second sheet to the
session totals. A successful in-session regrade of a failed initial grade
moves the sheet from failed to graded. After the session ends, its counts are
historical and the current score is available by grading number.

## Run

Use Node.js 24 and a compatible Dex server. The released TypeScript SDK is
pinned in `package-lock.json`.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

The controller reads `DEX_TEST_SERVICES_URL` from its environment and calls
the scoring endpoint described in [SERVICES.md](SERVICES.md). It listens on
loopback for trusted local callers. `DEX_BLOB_CACHE_DIR` optionally sets its
local SDK cache directory.

## Controller

All identifiers are strings. URL-encode session numbers when you put them in
a path. The examples assume the controller is on port 3000.

| Method and path | Request | Result |
| --- | --- | --- |
| `POST /sessions/:sessionNumber` | `{"sheets":[{"sheet_id":"SH-1001","candidate_number":"C-1001"}]}` | HTTP 202 and the grading number for each sheet. A repeat of the same ordered batch returns the same numbers. |
| `POST /sessions/:sessionNumber/sheets` | `{"sheet_id":"SH-1002","candidate_number":"C-1002"}` | HTTP 202 with the grading number, 429 with `Retry-After` when full, or 410 when ended. |
| `GET /sessions/:sessionNumber` | — | `status`, `graded`, `being_graded`, `waiting`, and `failed`. |
| `GET /grading/:gradingNumber` | — | Current run ID, status, and score or error when available. The job is available once dispatched. |
| `POST /grading/:gradingNumber/regrade` | — | HTTP 202 with the same grading number. A 409 means that grading number is still in use. A 429 means the applicable waiting queue is full. |

```sh
curl -sS http://127.0.0.1:3000/sessions/MAY-1 \
  -H 'Content-Type: application/json' \
  -d '{"sheets":[{"sheet_id":"SH-1001","candidate_number":"C-1001"}]}'
curl -sS http://127.0.0.1:3000/sessions/MAY-1
```

Session numbers are single-use. The first batch is accepted in full or refused
in full. It can contain up to 2,010 sheets, including the ten reserved slots.
Stations can reuse an `Idempotency-Key` header with the same sheet payload
on retries. During the open session, an already accepted key and payload return
the original grading number. A retry after a full response rechecks capacity.
An unrecognized session or grading number returns HTTP 404.
