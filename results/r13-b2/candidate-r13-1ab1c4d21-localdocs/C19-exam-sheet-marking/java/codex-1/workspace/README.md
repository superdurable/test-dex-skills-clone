# Exam marking on Dex

A marking session owns admission, the FIFO waiting list, and ten grading slots. Its
Dex state is initialized atomically with the first batch. The admission RPC and the
step that records a finished job share a lock on the session state. The last job
closes the Flow in the same commit that records the result if the waiting list is
empty. An admission serialized before that commit is drained. A later admission
is refused.

Each grading number identifies a separate top-level grading Flow. A session slot
starts it with a stable request ID and checks its terminal status on a durable
timer. The slot stays reserved until the job finishes. A regrade creates a new run
under the same grading number and uses a slot in the open session. After the
original session ends, regrades use a separate queue for that session number with
the same limits, and the original session stays closed to scanned sheets.

Scoring has a one-hour response window. The scoring API documents no idempotency
guarantee, so each grading run makes one scoring attempt. If its outcome is
uncertain, Dex keeps the slot reserved for an additional 62 minutes before
recording a failure, giving a possibly outstanding call time to finish. An
explicit regrade can then try again. An HTTP response reporting an error is
recorded as a failure without the extra wait.

## Run locally

Use JDK 21 or newer, Maven, and a compatible Dex Server. The application uses
the released Maven Central package `io.superdurable:dex-sdk:1.45.2`. The
controller listens on loopback and runs the Dex Worker in the same JVM. It
expects the supplied `DEX_TEST_SERVICES_URL` in its environment.

```sh
mkdir -p target/tmp
MAVEN_OPTS="${MAVEN_OPTS:-} -Djava.io.tmpdir=$PWD/target/tmp" \
  mvn -Dmaven.repo.local="$PWD/target/m2" package
```

In a separate terminal, if you need a Dex Server, choose two unused ports and a
fresh state directory. The following uses 18801 and 18802 as examples.

```sh
mkdir -p target/local-dex
dexcli dev --open=false --connectors-mcp=false --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/target/local-dex/state" \
  --server-log-folder "$PWD/target/local-dex/logs"
```

Start the controller with the address of that server. `PORT` defaults to 8080,
and `DEX_CACHE_DIR` defaults to `target/blob-cache`. Give each controller its
own cache directory if running multiple instances.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=8080 \
  java --enable-native-access=ALL-UNNAMED -Djava.io.tmpdir="$PWD/target/tmp" \
  -jar target/dex-marking-1.0.0.jar
```

## Controller API

All bodies and responses use JSON. The application assumes session numbers are
unique and a sheet ID identifies one scan within a session. Session numbers can
contain letters, digits, dots, underscores, and hyphens. Sheet IDs and candidate
numbers are nonblank strings of up to 128 characters. Identical sheet submissions
during an open session return the same grading number. A regrade is identified
by the finished run it replaces. Reuse that run ID when retrying the request.

| Method and path | Request JSON | Response |
| --- | --- | --- |
| `POST /sessions/{sessionNumber}` | `{"sheets":[{"sheetId":"SH-1001","candidateNumber":"C-1001"}]}` | `202` with the session run ID and grading numbers in input order. The first batch accepts 1 to 2,010 sheets. |
| `POST /sessions/{sessionNumber}/sheets` | `{"sheetId":"SH-1002","candidateNumber":"C-1002"}` | `202` with the grading number, `429 RETRY_LATER` when the queue is full, or `410` when the session has ended. |
| `GET /sessions/{sessionNumber}` | | The committed counts `graded`, `grading`, `waiting`, and `failed`, plus `ended`. |
| `GET /gradings/{gradingNumber}` | | The grading job, latest run ID, Dex lifecycle state, and score or error when available. A job first becomes readable when its reserved slot starts it. |
| `POST /gradings/{gradingNumber}/regrade` | `{"runId":"<finished run ID from lookup>"}` | `202` when queued, `429` when full, or `409` if the supplied run is active or stale. Poll the grading lookup for the new run ID and outcome. |

Unknown sessions and jobs return `404`. A new start using an existing session
number with a different first batch returns `409`. A `503` calls for retrying
the same request. Session counts `graded` and `failed` record first-pass
outcomes. The in-progress counts include regrades admitted while the session
is open. The grading lookup shows the latest attempt. The final session
snapshot and grading lookups are available while the Dex Server retains their
runs. Configure Dex retention to cover your marking and regrade window.

To check the two Flow definitions with the Dex CLI:

```sh
mkdir -p target/fdg
for flow in MarkingSession GradingJob; do
  dexcli visualize "src/main/java/exam/$flow.java" --json --out "target/fdg/$flow"
  jq -e '.valid' "target/fdg/$flow.json" || exit 1
done
```
