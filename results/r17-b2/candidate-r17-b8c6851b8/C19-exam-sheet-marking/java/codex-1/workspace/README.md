# Exam marking

A marking session has one Dex Flow with a stable ID derived from its session number. A grading job has a separate top-level Flow keyed by its grading number. A regrade starts a new run under that grading number. Sheet IDs are unique within a session.

The session starts with its first batch already recorded. Admission, dispatch, and completion take the same Attribute lock. Admission adds to a bounded FIFO queue and schedules the dispatcher when it can use a slot. The dispatcher commits up to ten reservations and the corresponding job-start Steps together. It leaves regrades of a busy grading number queued and can dispatch other eligible sheets. The completion Step releases a reservation and closes the session in the same commit when both the queue and the reservations are empty.

The job-start Step retries with a stable request ID. The tracker checks the returned run ID against the current run and reconciles terminal status before releasing the slot. Only the scheduler can start a grading run and it holds the grading number until the tracker releases it. Scoring runs in a separate Step with timeouts sized for the hour-long call. If delivery or the outcome is uncertain, the slot stays reserved for an additional hour before reporting failure. A confirmed error is visible in the grading job and can be regraded.

Regrades admitted while the marking session is open use its slots. Once it closes, a separate queue for that same session handles regrades under the same limits. This allows markers to redo work after incoming scans have closed. The session's graded and failed counts record the original marking pass. Waiting and grading include any regrades queued or active while the session is open. Grading lookup returns the latest run, and closed results remain available for the configured Dex retention period.

## Run locally

Use Java 17, Maven, and a compatible Dex Server. The project pins the released `io.superdurable:dex-sdk:1.45.2` artifact. This command builds the application and copies its runtime dependencies.

```sh
mvn verify dependency:copy-dependencies
```

Point the application at a running Dex Server. For a local server, you can run `dexcli dev --connectors-mcp=false --open=false` in a separate terminal and copy the Dex Server address it prints. Set `DEX_TEST_SERVICES_URL` to the scoring service address provided by the environment.

```sh
mkdir -p target/tmp
DEX_ADDRESS=127.0.0.1:8801 MARKING_PORT=8080 \
  java -Djava.io.tmpdir=target/tmp -cp 'target/classes:target/dependency/*' exam.Main
```

The controller listens on loopback by default. `MARKING_HOST` changes the bind address, and `MARKING_CACHE_DIR` changes the local Dex cache directory. The controller has no authentication and is meant to be used locally or behind a trusted service boundary.

## Controller API

| Method and path | Behavior |
| --- | --- |
| `POST /sessions` | Start a session with `{"sessionNumber":"EXAM-42","sheets":[{"sheetId":"SH-1001","candidateNumber":"C-001"}]}`. Returns 202 and the grading numbers in batch order. Send the same batch again to recover the same receipt. |
| `POST /sessions/EXAM-42/sheets` | Submit `{"sheetId":"SH-1002","candidateNumber":"C-002"}`. Returns 202 and the assigned grading number. A retry with the same sheet and candidate is safe while the session is open. |
| `GET /sessions/EXAM-42` | Read one committed snapshot with `status`, `graded`, `grading`, `waiting`, and `failed`. Reservations count as grading from dispatch until their result is reconciled. |
| `GET /gradings/{gradingNumber}` | Read a grading job once it starts. Returns the sheet identity, status, and either a score or a failure message once available. |
| `POST /gradings/{gradingNumber}/regrade` | Queue another grading run under the same grading number. Pass a unique `Idempotency-Key` header for each intended regrade and reuse it when retrying. The controller generates and returns a key when omitted. |

The first batch must have 1 to 2,000 distinct sheets. Station submissions return HTTP 429 with `Retry-After` and code `FULL` at capacity, or HTTP 410 with code `CLOSED` after the session ends. HTTP 404 indicates an unknown session or a grading job that has not started or is no longer retained. A transient Dex error returns HTTP 503 with `Retry-After`. After a 503, resend the same payload and reuse the same regrade key.

Each session number identifies a single session during the Dex retention period. Configure Dex retention to cover the board's required lookup and late-submission period. Where original scoring fails, the session counts the failure separately and still drains. A marker can regrade the failed job by its grading number.

These commands render the Flow graphs locally.

```sh
mkdir -p target/graphs
dexcli visualize src/main/java/exam/MarkingSessionFlow.java --json --lint app --out target/graphs/marking-session
dexcli visualize src/main/java/exam/SheetGradingFlow.java --json --lint app --out target/graphs/sheet-grading
```
