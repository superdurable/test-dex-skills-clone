# Marking sessions — incomplete prototype

This is a Java 17+ Maven prototype using the released `io.superdurable:dex-sdk:1.44.0`. It is **not ready for use**: it does not implement regrading, duplicate submission handling, or recovery of failed/stopped grading jobs. A duplicate grading number can leave a session stuck, and a retry after an uncertain admission may create duplicate work. The required concurrency and closure behavior under races have not been validated. Do not use this as a production marking process.

Assumptions: a session starts with 1–2,000 sheets; grading numbers are globally unique; session numbers are never reused; the scoring service is a fixed function returning 80. There is no UI or external service. The local controller is a trusted demo boundary with no authentication.

The session Flow stores counts and a durable Channel, launches up to ten independent grading Flows, and uses an atomic channel-empty completion decision. A grading Flow stores its score and reports completion to the session. The counter's lock serializes admission with updates. The wait count includes sheets reserved by a waiting branch until its execution records the transition; this can conservatively reject a submission as full. Stopped/failed child reconciliation and idempotent reporting require further work.

To build and run locally:

```sh
mkdir -p .home/tmp
mvn compile dependency:build-classpath -Dmdep.outputFile=.home/classpath
dexcli visualize src/main/java/board/SessionFlow.java --schema-version 2.0 --json --out definitions/session
dexcli visualize src/main/java/board/GradingFlow.java --schema-version 2.0 --json --out definitions/grading
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .home/zd
```

In another terminal (use `;` instead of `:` in the Java classpath on Windows):

```sh
java --enable-native-access=ALL-UNNAMED -cp "target/classes:$(cat .home/classpath)" board.Controller
```

Commands are `start SESSION GRADE...`, `send SESSION GRADE`, `session SESSION`, `grade GRADE`, and `quit`. A station must retry `RETRY` or `FULL`. `CLOSED_OR_UNKNOWN` combines a closed session with an unknown one. Other errors are printed and not translated into business outcomes.

The local demonstration started `session-test1` and persisted counts `graded=3, grading=0, waiting=0`. Both Flow files rendered as valid FDG 2.0. This does not establish behavior under concurrent arrivals, queue saturation, child failure, or Worker restart.
