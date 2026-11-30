# Exam marking

The marking session owns station admission and progress. Dex starts it with the first batch already in a durable FIFO. A short shared lock serializes admission, slot reservation, settlement and closure. Reserving a slot commits before the worker starts an independently tracked grading Flow. Each slot follows the run it started through terminal status. The last settlement closes the Flow in the same commit when the FIFO and active slots are empty.

A grading number follows one scanned sheet across its first grading run and subsequent regrade runs. An open session queues regrades alongside new sheets. After it closes, a separate regrade queue for the same session maintains the same ten-slot limit without reopening station intake. The marking session's graded count records successful first passes. Regrade results are available by grading number.

The scoring call has its own timeout and one automatic attempt because the provided service does not specify idempotency. A confirmed scoring failure is recorded. When completion is uncertain, the slot stays reserved for the service's maximum call duration before it is released. A marker can request a new run after a failed grade.

## Run

Use JDK 21 or newer, Maven, and a Dex Server compatible with the pinned Java SDK `io.superdurable:dex-sdk:1.45.2`. Start the application with the existing Dex Server address and the provided scoring URL in the environment.

```sh
mvn package
DEX_SERVER_ADDRESS=127.0.0.1:8801 MARKING_PORT=8080 \
  java --enable-native-access=ALL-UNNAMED -jar target/exam-marking-1.0.0.jar
```

The controller listens on loopback only. `DEX_CACHE_DIR` defaults to `.dex-cache`. A separate development Server needs two free ports and its own state directory. The following command uses ports 18801 and 18802.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.work/dex-state" \
  --flow-rendering-dir "$PWD/target/flows" --open=false --connectors-mcp=false &
marking_dex_pid=$!
echo "$marking_dex_pid"
```

Point `DEX_SERVER_ADDRESS` at that Server's gRPC port. `./verify-source.sh` builds the JAR and validates both FDG graphs using `dexcli` and `jq`.

## Controller

JSON responses include an HTTP status. Send requests with `Content-Type: application/json`.

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /sessions/{sessionNumber}` | `{"requestId":"batch-1","sheets":[{"sheetId":"SH-1001","candidateNumber":"C-1001"}]}` | `201` with the session run ID and grading numbers in batch order. At most 2,000 enter the FIFO at start. If the batch exceeds that, send sheets starting at the zero-based `retryLaterFromIndex` through the station endpoint. A value of `-1` means the entire batch was accepted. |
| `POST /sessions/{sessionNumber}/sheets` | `{"requestId":"scan-2","sheet":{"sheetId":"SH-1002","candidateNumber":"C-1002"}}` | `202` with the assigned grading number, `429` to retry a full queue, or `410` after closure. |
| `GET /sessions/{sessionNumber}` | | `200` with `graded`, `beingGraded`, `waiting`, `failed`, and `ended`. A reserved slot counts toward `beingGraded` until settlement. |
| `GET /grading/{gradingNumber}` | | `200` with the latest grading run, its status, and score or error when recorded. This lookup is available once the first grading run starts. |
| `POST /grading/{gradingNumber}/regrade` | `{"requestId":"marker-1","expectedRunId":"<runId from GET>"}` | `202` for a queued regrade of that terminal run. Keep polling the same grading number for its new run ID and result. A stale run ID or a grading number with work already in progress returns `409`. |

Use a distinct request ID for each new station action. Replay the same request ID and payload after a timeout or retry response. Replaying a previously accepted sheet returns its original receipt, even after the session closes. A different start request for an existing session number returns `409`.

Dex retains session state, grading runs, and admission receipts according to the Server's retention settings. The application assumes those settings cover the board's lookup and retry window. The controller is intended for trusted local callers.
